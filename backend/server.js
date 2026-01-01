const express = require('express');
const cors = require('cors');
const { Pool } = require('pg');
const mqtt = require('mqtt');
const jwt = require('jsonwebtoken');
const { OAuth2Client } = require('google-auth-library');
const httpProxy = require('http-proxy');
const cron = require('node-cron');
const rateLimit = require('express-rate-limit');
require('dotenv').config();

// ============ PRODUCTION CONFIGURATION VALIDATION ============

const requiredEnvVars = [
  'DB_HOST', 'DB_PORT', 'DB_NAME', 'DB_USER', 'DB_PASSWORD',
  'JWT_SECRET', 'GOOGLE_CLIENT_ID', 'MQTT_HOST'
];

const missingEnvVars = requiredEnvVars.filter(v => !process.env[v]);
if (missingEnvVars.length > 0) {
  console.error('❌ Missing required environment variables:', missingEnvVars.join(', '));
  process.exit(1);
}

const isProduction = process.env.NODE_ENV === 'production';
const PORT = parseInt(process.env.PORT) || 8080;

// ============ КОНСТАНТИ ============
const MAX_SCHEDULES_PER_DEVICE = 3; // Максимум розкладів на пристрій

// ============ EXPRESS APP SETUP ============

const app = express();

// Security: Proper CORS configuration
const allowedOrigins = process.env.FRONTEND_URL 
  ? process.env.FRONTEND_URL.split(',').map(url => url.trim())
  : ['http://localhost:3000'];

app.use(cors({
  origin: (origin, callback) => {
    if (!origin || allowedOrigins.includes(origin)) {
      callback(null, true);
    } else {
      callback(new Error('Not allowed by CORS'));
    }
  },
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'DELETE'],
  allowedHeaders: ['Content-Type', 'Authorization']
}));

app.use(express.json({ limit: '1mb' }));

// Security: Request timeout
app.use((req, res, next) => {
  req.setTimeout(30000);
  res.setTimeout(30000);
  next();
});

// Security: Rate limiting
const generalLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 100,
  message: { error: 'Too many requests, please try again later' },
  standardHeaders: true,
  legacyHeaders: false,
});

const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 5,
  message: { error: 'Too many authentication attempts' },
  standardHeaders: true,
  legacyHeaders: false,
});

const deviceControlLimiter = rateLimit({
  windowMs: 1 * 60 * 1000, // 1 minute
  max: 30,
  message: { error: 'Too many control commands' },
  standardHeaders: true,
  legacyHeaders: false,
});

app.use('/api/', generalLimiter);
app.use('/api/auth/', authLimiter);
app.use('/api/devices/:deviceId/control', deviceControlLimiter);

// ============ DATABASE CONNECTION WITH POOLING ============

const pool = new Pool({
  user: process.env.DB_USER,
  host: process.env.DB_HOST,
  database: process.env.DB_NAME,
  password: process.env.DB_PASSWORD,
  port: parseInt(process.env.DB_PORT),
  max: 20, // Maximum pool size
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 2000,
  ssl: isProduction ? { rejectUnauthorized: false } : false
});

pool.on('error', (err) => {
  console.error('❌ Unexpected database error:', err);
  // In production, send to monitoring service (Sentry, etc.)
});

// ============ GOOGLE OAUTH CLIENT ============

const googleClient = new OAuth2Client(process.env.GOOGLE_CLIENT_ID);
const JWT_SECRET = process.env.JWT_SECRET;

// ============ MQTT CONNECTION ============

const mqttOptions = {
  host: process.env.MQTT_HOST,
  port: parseInt(process.env.MQTT_PORT) || 1883,
  protocol: process.env.MQTT_PROTOCOL || 'mqtt',
  reconnectPeriod: 1000,
  clientId: `NodeJS_Backend_${Date.now()}`,
  clean: true,
  connectTimeout: 30000,
  keepalive: 60
};

if (process.env.MQTT_USERNAME) {
  mqttOptions.username = process.env.MQTT_USERNAME;
  mqttOptions.password = process.env.MQTT_PASSWORD;
}

const mqttClient = mqtt.connect(mqttOptions);

// Security: Limited in-memory storage with cleanup
const deviceStatuses = new Map();
const deviceConfirmationCodes = new Map();
const MAX_DEVICE_STATUS_AGE = 24 * 60 * 60 * 1000; // 24 hours

// ============ CRON JOBS ============

// Daily cleanup at midnight (Kiev timezone)
cron.schedule('0 0 * * *', async () => {
  console.log('🕛 Starting daily data cleanup...');
  const startTime = Date.now();
  
  try {
    const client = await pool.connect();
    
    try {
      await client.query('BEGIN');
      
      const deleteResult = await client.query('DELETE FROM energy_data WHERE created_at < CURRENT_DATE');
      
      let resetCommandsSent = 0;
      const resetPromises = [];
      
      deviceStatuses.forEach((status, deviceId) => {
        if (status.online) {
          const promise = new Promise((resolve) => {
            const commandTopic = `solar/${deviceId}/command`;
            mqttClient.publish(commandTopic, JSON.stringify({
              command: 'resetEnergy',
              state: true,
              timestamp: Date.now(),
              reason: 'daily_reset'
            }), { qos: 1 }, () => resolve());
            resetCommandsSent++;
          });
          resetPromises.push(promise);
        }
      });
      
      await Promise.all(resetPromises);
      await client.query('COMMIT');
      
      console.log(`✅ Cleanup completed in ${Date.now() - startTime}ms: deleted ${deleteResult.rowCount} records, reset ${resetCommandsSent} devices`);
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  } catch (error) {
    console.error('❌ Cleanup error:', error);
  }
}, { scheduled: true, timezone: "Europe/Kiev" });

// Schedule execution every minute
cron.schedule('* * * * *', async () => {
  try {
    const now = new Date();
    const currentHour = now.getHours();
    const currentMinute = now.getMinutes();
    const currentDayOfWeek = now.getDay();
    
    // Time-based schedules - batch processing
    const timeSchedules = await pool.query(
      `SELECT s.*, d.device_id as device_device_id
       FROM energy_schedules s
       JOIN devices d ON d.device_id = s.device_id
       WHERE s.is_enabled = true 
         AND s.schedule_type = 'time'
         AND s.next_execution IS NOT NULL
         AND s.next_execution <= $1`,
      [now]
    );
    
    // Execute all time schedules in parallel
    if (timeSchedules.rows.length > 0) {
      await Promise.all(timeSchedules.rows.map(schedule => 
        executeTimeSchedule(schedule).catch(err => 
          console.error(`Failed to execute time schedule ${schedule.id}:`, err)
        )
      ));
    }
    
    // Range-based schedules - batch processing
    const rangeSchedules = await pool.query(
      `SELECT s.*, d.device_id as device_device_id
       FROM energy_schedules s
       JOIN devices d ON d.device_id = s.device_id
       WHERE s.is_enabled = true 
         AND s.schedule_type = 'range'`
    );
    
    // Check and execute range schedules in parallel
    if (rangeSchedules.rows.length > 0) {
      await Promise.all(rangeSchedules.rows.map(schedule => 
        checkAndExecuteRangeSchedule(schedule, currentHour, currentMinute, currentDayOfWeek)
          .catch(err => console.error(`Failed to check range schedule ${schedule.id}:`, err))
      ));
    }
  } catch (error) {
    console.error('❌ Schedule cron error:', error);
  }
}, { scheduled: true, timezone: "Europe/Kiev" });

// ============ SCHEDULE EXECUTION ============

async function executeTimeSchedule(schedule) {
  const client = await pool.connect();
  
  try {
    await client.query('BEGIN');
    
    const deviceId = schedule.device_id;
    const targetMode = schedule.target_mode;
    
    const currentModeResult = await client.query(
      'SELECT current_mode FROM device_energy_modes WHERE device_id = $1',
      [deviceId]
    );
    
    const oldMode = currentModeResult.rows.length > 0 ? currentModeResult.rows[0].current_mode : null;
    
    // Skip if already in target mode
    if (oldMode === targetMode) {
      await client.query('COMMIT');
      return;
    }
    
    await client.query(
      `INSERT INTO device_energy_modes (device_id, current_mode, changed_by, last_changed)
       VALUES ($1, $2, 'schedule', CURRENT_TIMESTAMP)
       ON CONFLICT (device_id) 
       DO UPDATE SET current_mode = $2, changed_by = 'schedule', last_changed = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP`,
      [deviceId, targetMode]
    );
    
    await client.query(
      `INSERT INTO energy_mode_history (device_id, from_mode, to_mode, changed_by, schedule_id)
       VALUES ($1, $2, $3, 'schedule', $4)`,
      [deviceId, oldMode, targetMode, schedule.id]
    );
    
    if (schedule.repeat_type === 'once') {
      await client.query(
        `UPDATE energy_schedules SET last_executed = CURRENT_TIMESTAMP, next_execution = NULL, is_enabled = false WHERE id = $1`,
        [schedule.id]
      );
    } else {
      await client.query(
        `UPDATE energy_schedules SET last_executed = CURRENT_TIMESTAMP,
         next_execution = calculate_next_execution(hour, minute, repeat_type, repeat_days, CURRENT_TIMESTAMP) WHERE id = $1`,
        [schedule.id]
      );
    }
    
    await client.query('COMMIT');
    
    // Send MQTT command (non-blocking)
    mqttClient.publish(`solar/${deviceId}/command`, JSON.stringify({
      command: 'setEnergyMode',
      mode: targetMode,
      timestamp: Date.now(),
      source: 'schedule',
      scheduleName: schedule.name
    }), { qos: 1 });
    
    console.log(`✅ Executed TIME schedule: ${schedule.name} (${deviceId} → ${targetMode})`);
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

async function checkAndExecuteRangeSchedule(schedule, currentHour, currentMinute, currentDayOfWeek) {
  const { id, device_id: deviceId, name, target_mode: targetMode, secondary_mode: secondaryMode,
          start_hour: startHour, start_minute: startMinute, end_hour: endHour, end_minute: endMinute,
          repeat_type: repeatType, repeat_days: repeatDays } = schedule;
  
  if (!shouldRunToday(repeatType, repeatDays, currentDayOfWeek)) return;
  
  const currentTimeMinutes = currentHour * 60 + currentMinute;
  const startTimeMinutes = startHour * 60 + startMinute;
  const endTimeMinutes = endHour * 60 + endMinute;
  
  let isInRange;
  if (endTimeMinutes <= startTimeMinutes) {
    isInRange = currentTimeMinutes >= startTimeMinutes || currentTimeMinutes < endTimeMinutes;
  } else {
    isInRange = currentTimeMinutes >= startTimeMinutes && currentTimeMinutes < endTimeMinutes;
  }
  
  const effectiveSecondaryMode = secondaryMode || (targetMode === 'solar' ? 'grid' : 'solar');
  const expectedMode = isInRange ? targetMode : effectiveSecondaryMode;
  
  const currentModeResult = await pool.query(
    'SELECT current_mode FROM device_energy_modes WHERE device_id = $1',
    [deviceId]
  );
  const currentMode = currentModeResult.rows.length > 0 ? currentModeResult.rows[0].current_mode : null;
  
  const isStartTransition = currentHour === startHour && currentMinute === startMinute;
  const isEndTransition = currentHour === endHour && currentMinute === endMinute;
  
  if ((isStartTransition || isEndTransition) && currentMode !== expectedMode) {
    console.log(`📅 RANGE schedule: ${name} (${deviceId}: ${currentMode} → ${expectedMode})`);
    await executeRangeModeChange(deviceId, currentMode, expectedMode, schedule);
  }
}

function shouldRunToday(repeatType, repeatDays, currentDayOfWeek) {
  switch (repeatType) {
    case 'once':
    case 'daily':
      return true;
    case 'weekdays':
      return currentDayOfWeek >= 1 && currentDayOfWeek <= 5;
    case 'weekends':
      return currentDayOfWeek === 0 || currentDayOfWeek === 6;
    case 'weekly':
      return repeatDays && repeatDays.includes(currentDayOfWeek);
    default:
      return true;
  }
}

async function executeRangeModeChange(deviceId, oldMode, newMode, schedule) {
  const client = await pool.connect();
  
  try {
    await client.query('BEGIN');
    
    // Skip if already in target mode
    if (oldMode === newMode) {
      await client.query('COMMIT');
      return;
    }
    
    await client.query(
      `INSERT INTO device_energy_modes (device_id, current_mode, changed_by, last_changed)
       VALUES ($1, $2, 'schedule_range', CURRENT_TIMESTAMP)
       ON CONFLICT (device_id) 
       DO UPDATE SET current_mode = $2, changed_by = 'schedule_range', last_changed = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP`,
      [deviceId, newMode]
    );
    
    await client.query(
      `INSERT INTO energy_mode_history (device_id, from_mode, to_mode, changed_by, schedule_id)
       VALUES ($1, $2, $3, 'schedule_range', $4)`,
      [deviceId, oldMode, newMode, schedule.id]
    );
    
    await client.query(`UPDATE energy_schedules SET last_executed = CURRENT_TIMESTAMP WHERE id = $1`, [schedule.id]);
    
    await client.query('COMMIT');
    
    mqttClient.publish(`solar/${deviceId}/command`, JSON.stringify({
      command: 'setEnergyMode',
      mode: newMode,
      timestamp: Date.now(),
      source: 'schedule_range',
      scheduleName: schedule.name
    }), { qos: 1 });
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

// ============ CONFLICT DETECTION ============

async function detectScheduleConflicts(client, deviceId, scheduleData, excludeScheduleId = null) {
  const { scheduleType, hour, minute, startHour, startMinute, endHour, endMinute, repeatType, repeatDays } = scheduleData;

  let query = `SELECT * FROM energy_schedules WHERE device_id = $1 AND is_enabled = true`;
  const params = [deviceId];

  if (excludeScheduleId) {
    query += ` AND id != $2`;
    params.push(excludeScheduleId);
  }

  const existingSchedules = await client.query(query, params);
  
  if (existingSchedules.rows.length === 0) {
    return { conflicts: [], hasConflicts: false };
  }

  const conflicts = [];

  for (const existing of existingSchedules.rows) {
    if (!daysOverlap(repeatType, repeatDays, existing.repeat_type, existing.repeat_days)) {
      continue;
    }

    let conflict = null;

    if (scheduleType === 'time' && existing.schedule_type === 'time') {
      if (hour === existing.hour && minute === existing.minute) {
        conflict = {
          type: 'TIME_EXACT_MATCH',
          existingId: existing.id,
          existingName: existing.name,
          time: `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`,
          message: `Час збігається з "${existing.name}"`
        };
      }
    } else if (scheduleType === 'time' && existing.schedule_type === 'range') {
      if (timeInRange(hour, minute, existing.start_hour, existing.start_minute, existing.end_hour, existing.end_minute)) {
        conflict = {
          type: 'TIME_IN_RANGE',
          existingId: existing.id,
          existingName: existing.name,
          time: `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`,
          range: `${String(existing.start_hour).padStart(2, '0')}:${String(existing.start_minute).padStart(2, '0')} - ${String(existing.end_hour).padStart(2, '0')}:${String(existing.end_minute).padStart(2, '0')}`,
          message: `Час потрапляє в діапазон "${existing.name}"`
        };
      }
    } else if (scheduleType === 'range' && existing.schedule_type === 'time') {
      if (timeInRange(existing.hour, existing.minute, startHour, startMinute, endHour, endMinute)) {
        conflict = {
          type: 'RANGE_CONTAINS_TIME',
          existingId: existing.id,
          existingName: existing.name,
          range: `${String(startHour).padStart(2, '0')}:${String(startMinute).padStart(2, '0')} - ${String(endHour).padStart(2, '0')}:${String(endMinute).padStart(2, '0')}`,
          time: `${String(existing.hour).padStart(2, '0')}:${String(existing.minute).padStart(2, '0')}`,
          message: `Діапазон містить час розкладу "${existing.name}"`
        };
      }
    } else if (scheduleType === 'range' && existing.schedule_type === 'range') {
      const overlap = rangesOverlap(startHour, startMinute, endHour, endMinute,
                                     existing.start_hour, existing.start_minute, existing.end_hour, existing.end_minute);
      if (overlap) {
        conflict = {
          type: 'RANGE_OVERLAP',
          existingId: existing.id,
          existingName: existing.name,
          newRange: `${String(startHour).padStart(2, '0')}:${String(startMinute).padStart(2, '0')} - ${String(endHour).padStart(2, '0')}:${String(endMinute).padStart(2, '0')}`,
          existingRange: `${String(existing.start_hour).padStart(2, '0')}:${String(existing.start_minute).padStart(2, '0')} - ${String(existing.end_hour).padStart(2, '0')}:${String(existing.end_minute).padStart(2, '0')}`,
          overlapPeriod: overlap,
          message: `Діапазони перекриваються з "${existing.name}"`
        };
      }
    }

    if (conflict) conflicts.push(conflict);
  }

  return { conflicts, hasConflicts: conflicts.length > 0 };
}

function daysOverlap(repeatType1, repeatDays1, repeatType2, repeatDays2) {
  const days1 = getScheduleDays(repeatType1, repeatDays1);
  const days2 = getScheduleDays(repeatType2, repeatDays2);
  return days1.some(day => days2.includes(day));
}

function getScheduleDays(repeatType, repeatDays) {
  switch (repeatType) {
    case 'once':
    case 'daily':
      return [0, 1, 2, 3, 4, 5, 6];
    case 'weekdays':
      return [1, 2, 3, 4, 5];
    case 'weekends':
      return [0, 6];
    case 'weekly':
      return repeatDays || [0, 1, 2, 3, 4, 5, 6];
    default:
      return [0, 1, 2, 3, 4, 5, 6];
  }
}

function timeInRange(hour, minute, startHour, startMinute, endHour, endMinute) {
  const timeMinutes = hour * 60 + minute;
  const startMinutes = startHour * 60 + startMinute;
  const endMinutes = endHour * 60 + endMinute;

  if (endMinutes <= startMinutes) {
    return timeMinutes >= startMinutes || timeMinutes < endMinutes;
  }
  
  return timeMinutes >= startMinutes && timeMinutes < endMinutes;
}

function rangesOverlap(start1H, start1M, end1H, end1M, start2H, start2M, end2H, end2M) {
  const start1 = start1H * 60 + start1M;
  const end1 = end1H * 60 + end1M;
  const start2 = start2H * 60 + start2M;
  const end2 = end2H * 60 + end2M;

  const range1Midnight = end1 <= start1;
  const range2Midnight = end2 <= start2;

  if (range1Midnight && range2Midnight) return 'Обидва діапазони через північ';
  
  if (range1Midnight) {
    if (start2 >= start1 || end2 <= end1) {
      return `${String(Math.max(start1, start2) / 60 | 0).padStart(2, '0')}:${String(Math.max(start1, start2) % 60).padStart(2, '0')} - ${String(Math.min(end1, end2) / 60 | 0).padStart(2, '0')}:${String(Math.min(end1, end2) % 60).padStart(2, '0')}`;
    }
  }

  if (range2Midnight) {
    if (start1 >= start2 || end1 <= end2) {
      return `${String(Math.max(start1, start2) / 60 | 0).padStart(2, '0')}:${String(Math.max(start1, start2) % 60).padStart(2, '0')} - ${String(Math.min(end1, end2) / 60 | 0).padStart(2, '0')}:${String(Math.min(end1, end2) % 60).padStart(2, '0')}`;
    }
  }

  if (!range1Midnight && !range2Midnight) {
    if (start1 < end2 && start2 < end1) {
      const overlapStart = Math.max(start1, start2);
      const overlapEnd = Math.min(end1, end2);
      return `${String(overlapStart / 60 | 0).padStart(2, '0')}:${String(overlapStart % 60).padStart(2, '0')} - ${String(overlapEnd / 60 | 0).padStart(2, '0')}:${String(overlapEnd % 60).padStart(2, '0')}`;
    }
  }

  return null;
}

function calculateNextExecution(hour, minute, repeatType, repeatDays, fromTime = null) {
  const now = fromTime ? new Date(fromTime) : new Date();
  const nextTime = new Date(now);
  nextTime.setHours(hour, minute, 0, 0);
  
  if (nextTime <= now) {
    nextTime.setDate(nextTime.getDate() + 1);
  }
  
  switch (repeatType) {
    case 'once':
    case 'daily':
      return nextTime;
      
    case 'weekdays':
      while (nextTime.getDay() === 0 || nextTime.getDay() === 6) {
        nextTime.setDate(nextTime.getDate() + 1);
      }
      return nextTime;
      
    case 'weekends':
      while (nextTime.getDay() !== 0 && nextTime.getDay() !== 6) {
        nextTime.setDate(nextTime.getDate() + 1);
      }
      return nextTime;
      
    case 'weekly':
      if (!repeatDays || repeatDays.length === 0) return nextTime;
      
      const currentDay = nextTime.getDay();
      let minDaysAhead = 7;
      
      for (const targetDay of repeatDays) {
        let daysAhead = (targetDay - currentDay + 7) % 7;
        if (daysAhead === 0 && nextTime > now) return nextTime;
        if (daysAhead === 0) daysAhead = 7;
        if (daysAhead < minDaysAhead) minDaysAhead = daysAhead;
      }
      
      nextTime.setDate(nextTime.getDate() + minDaysAhead);
      return nextTime;
      
    default:
      return nextTime;
  }
}

// ============ MQTT HANDLERS ============

mqttClient.on('connect', () => {
  console.log('✅ Connected to MQTT broker');
  mqttClient.subscribe('solar/+/status');
  mqttClient.subscribe('solar/+/online');
  mqttClient.subscribe('solar/+/confirmation');
  mqttClient.subscribe('solar/+/response');
  mqttClient.subscribe('solar/+/energy');
});

mqttClient.on('error', (error) => console.error('❌ MQTT error:', error));
mqttClient.on('reconnect', () => console.log('🔄 MQTT reconnecting...'));

// Async MQTT message handler to prevent blocking
mqttClient.on('message', (topic, message) => {
  const topicParts = topic.split('/');
  if (topicParts.length < 3) return;
  
  const deviceId = topicParts[1];
  const messageType = topicParts[2];
  
  // Process message asynchronously
  processMqttMessage(deviceId, messageType, message).catch(err => {
    console.error(`❌ Error processing MQTT message from ${deviceId}:`, err);
  });
});

async function processMqttMessage(deviceId, messageType, message) {
  try {
    if (messageType === 'status') {
      const status = JSON.parse(message.toString());
      
      if (status.confirmationCode) {
        deviceConfirmationCodes.set(deviceId, status.confirmationCode);
      }
      
      deviceStatuses.set(deviceId, { ...status, lastSeen: new Date(), online: true });
      
      // Save energy data asynchronously
      if (status.powerKw !== undefined && status.energyKwh !== undefined) {
        saveEnergyData(deviceId, status.powerKw, status.energyKwh).catch(err => 
          console.error(`Failed to save energy data for ${deviceId}:`, err)
        );
      }
      
      // Save device status asynchronously
      const deviceExists = await pool.query('SELECT id FROM devices WHERE device_id = $1', [deviceId]);
      if (deviceExists.rows.length > 0) {
        saveDeviceStatus(deviceId, status).catch(err =>
          console.error(`Failed to save device status for ${deviceId}:`, err)
        );
      }
      
    } else if (messageType === 'online') {
      const isOnline = message.toString().toLowerCase() === 'true' || message.toString() === '1';
      const currentStatus = deviceStatuses.get(deviceId) || {};
      deviceStatuses.set(deviceId, { ...currentStatus, online: isOnline, lastSeen: new Date() });
      
    } else if (messageType === 'confirmation') {
      deviceConfirmationCodes.set(deviceId, message.toString());
      
    } else if (messageType === 'energy') {
      const energyData = JSON.parse(message.toString());
      await saveEnergyData(deviceId, energyData.powerKw, energyData.energyKwh);
      
      const currentStatus = deviceStatuses.get(deviceId) || {};
      deviceStatuses.set(deviceId, {
        ...currentStatus,
        powerKw: energyData.powerKw,
        energyKwh: energyData.energyKwh,
        lastEnergyUpdate: new Date()
      });
    }
  } catch (error) {
    throw error;
  }
}

async function saveEnergyData(deviceId, powerKw, energyKwh, timestamp = null) {
  try {
    const timestampValue = timestamp ? new Date(timestamp) : new Date();
    await pool.query(
      `INSERT INTO energy_data (device_id, power_kw, energy_kwh, timestamp) VALUES ($1, $2, $3, $4)`,
      [deviceId, parseFloat(powerKw), parseFloat(energyKwh), timestampValue]
    );
  } catch (error) {
    throw error;
  }
}

async function saveDeviceStatus(deviceId, status) {
  try {
    await pool.query(
      `INSERT INTO device_history (device_id, relay_state, wifi_rssi, uptime, free_heap)
       VALUES ($1, $2, $3, $4, $5)`,
      [deviceId, status.relayState, status.wifiRSSI, status.uptime, status.freeHeap]
    );
  } catch (error) {
    throw error;
  }
}

// ============ MIDDLEWARE ============

const authenticateToken = async (req, res, next) => {
  const authHeader = req.headers['authorization'];
  const token = authHeader && authHeader.split(' ')[1];
  
  if (!token) {
    return res.status(401).json({ error: 'Access token required' });
  }
  
  jwt.verify(token, JWT_SECRET, async (err, user) => {
    if (err) {
      return res.status(403).json({ error: 'Invalid or expired token' });
    }
    req.user = user;
    next();
  });
};

// ============ API ROUTES ============

app.get('/health', (req, res) => {
  res.json({ 
    status: 'ok', 
    mqtt: mqttClient.connected,
    timestamp: new Date(),
    devices: deviceStatuses.size,
    environment: process.env.NODE_ENV,
    features: {
      dailyCleanup: 'enabled_00:00_Kiev',
      energySchedules: 'enabled_every_minute',
      rangeSchedules: 'enabled',
      conflictDetection: 'enabled',
      scheduleLimit: `${MAX_SCHEDULES_PER_DEVICE}_per_device`,
      rateLimiting: 'enabled',
      security: 'production'
    }
  });
});

app.get('/', (req, res) => {
  res.json({
    message: 'Solar Controller API',
    version: '3.1.0',
    environment: process.env.NODE_ENV,
    features: {
      energy_tracking: 'enabled',
      daily_reset: '00:00 Kiev',
      energy_mode_switching: 'manual + automatic',
      schedule_types: 'time + range',
      conflict_detection: 'enabled',
      schedule_limit: `${MAX_SCHEDULES_PER_DEVICE} per device`,
      security: 'production-ready'
    }
  });
});

app.post('/api/auth/google', async (req, res) => {
  const client = await pool.connect();
  try {
    const { credential } = req.body;
    
    if (!credential) {
      return res.status(400).json({ error: 'Credential is required' });
    }
    
    const ticket = await googleClient.verifyIdToken({ 
      idToken: credential, 
      audience: process.env.GOOGLE_CLIENT_ID 
    });
    const payload = ticket.getPayload();
    
    await client.query('BEGIN');
    
    let user = await client.query('SELECT * FROM users WHERE google_id = $1', [payload['sub']]);
    
    if (user.rows.length === 0) {
      user = await client.query(
        `INSERT INTO users (google_id, email, name, picture, created_at, last_login) 
         VALUES ($1, $2, $3, $4, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP) RETURNING *`,
        [payload['sub'], payload['email'], payload['name'], payload['picture']]
      );
    } else {
      user = await client.query(
        `UPDATE users SET email = $2, name = $3, picture = $4, last_login = CURRENT_TIMESTAMP 
         WHERE google_id = $1 RETURNING *`,
        [payload['sub'], payload['email'], payload['name'], payload['picture']]
      );
    }
    
    await client.query('COMMIT');
    
    const token = jwt.sign(
      { id: user.rows[0].id, googleId: user.rows[0].google_id, email: user.rows[0].email }, 
      JWT_SECRET, 
      { expiresIn: '7d' }
    );
    
    res.json({ 
      token, 
      user: { 
        id: user.rows[0].id, 
        email: user.rows[0].email, 
        name: user.rows[0].name, 
        picture: user.rows[0].picture 
      } 
    });
  } catch (error) {
    await client.query('ROLLBACK');
    console.error('❌ Authentication error:', error);
    res.status(500).json({ error: 'Authentication failed' });
  } finally {
    client.release();
  }
});

app.get('/api/auth/me', authenticateToken, async (req, res) => {
  try {
    const result = await pool.query(
      'SELECT id, email, name, picture FROM users WHERE id = $1', 
      [req.user.id]
    );
    
    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'User not found' });
    }
    
    res.json(result.rows[0]);
  } catch (error) {
    console.error('❌ Error fetching user:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.get('/api/devices', authenticateToken, async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT DISTINCT d.*, ud.is_owner, ud.added_at
       FROM devices d 
       JOIN user_devices ud ON d.id = ud.device_id
       WHERE ud.user_id = $1 
       ORDER BY ud.added_at DESC`,
      [req.user.id]
    );
    
    const devices = result.rows.map(device => ({
      ...device,
      status: deviceStatuses.get(device.device_id) || { online: false }
    }));
    
    res.json(devices);
  } catch (error) {
    console.error('❌ Error fetching devices:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.get('/api/devices/:deviceId/energy-mode', authenticateToken, async (req, res) => {
  try {
    const { deviceId } = req.params;
    
    const accessCheck = await pool.query(
      `SELECT 1 FROM user_devices ud 
       JOIN devices d ON d.id = ud.device_id 
       WHERE ud.user_id = $1 AND d.device_id = $2`,
      [req.user.id, deviceId]
    );
    
    if (accessCheck.rows.length === 0) {
      return res.status(403).json({ error: 'Access denied' });
    }
    
    let modeResult = await pool.query(
      'SELECT * FROM device_energy_modes WHERE device_id = $1', 
      [deviceId]
    );
    
    if (modeResult.rows.length === 0) {
      modeResult = await pool.query(
        `INSERT INTO device_energy_modes (device_id, current_mode, changed_by) 
         VALUES ($1, 'solar', 'default') RETURNING *`,
        [deviceId]
      );
    }
    
    const mode = modeResult.rows[0];
    res.json({
      deviceId: mode.device_id,
      currentMode: mode.current_mode,
      lastChanged: mode.last_changed,
      changedBy: mode.changed_by
    });
  } catch (error) {
    console.error('❌ Error fetching energy mode:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.post('/api/devices/:deviceId/energy-mode', authenticateToken, async (req, res) => {
  const client = await pool.connect();
  
  try {
    await client.query('BEGIN');
    
    const { deviceId } = req.params;
    const { mode } = req.body;
    
    if (!mode || !['solar', 'grid'].includes(mode)) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'Invalid mode. Must be "solar" or "grid"' });
    }
    
    const accessCheck = await client.query(
      `SELECT 1 FROM user_devices ud 
       JOIN devices d ON d.id = ud.device_id 
       WHERE ud.user_id = $1 AND d.device_id = $2`,
      [req.user.id, deviceId]
    );
    
    if (accessCheck.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(403).json({ error: 'Access denied' });
    }
    
    const currentModeResult = await client.query(
      'SELECT current_mode FROM device_energy_modes WHERE device_id = $1', 
      [deviceId]
    );
    const oldMode = currentModeResult.rows.length > 0 ? currentModeResult.rows[0].current_mode : null;
    
    if (oldMode === mode) {
      await client.query('ROLLBACK');
      return res.json({ success: true, message: 'Mode already set', currentMode: mode });
    }
    
    await client.query(
      `INSERT INTO device_energy_modes (device_id, current_mode, changed_by, last_changed)
       VALUES ($1, $2, 'manual', CURRENT_TIMESTAMP)
       ON CONFLICT (device_id) 
       DO UPDATE SET current_mode = $2, changed_by = 'manual', last_changed = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP`,
      [deviceId, mode]
    );
    
    await client.query(
      `INSERT INTO energy_mode_history (device_id, from_mode, to_mode, changed_by) 
       VALUES ($1, $2, $3, 'manual')`,
      [deviceId, oldMode, mode]
    );
    
    await client.query('COMMIT');
    
    mqttClient.publish(`solar/${deviceId}/command`, JSON.stringify({
      command: 'setEnergyMode',
      mode: mode,
      timestamp: Date.now(),
      source: 'manual'
    }), { qos: 1 });
    
    res.json({ 
      success: true, 
      deviceId, 
      currentMode: mode, 
      previousMode: oldMode, 
      changedBy: 'manual', 
      timestamp: new Date() 
    });
  } catch (error) {
    await client.query('ROLLBACK');
    console.error('❌ Error setting energy mode:', error);
    res.status(500).json({ error: 'Internal server error' });
  } finally {
    client.release();
  }
});

app.get('/api/devices/:deviceId/energy-mode/history', authenticateToken, async (req, res) => {
  try {
    const { deviceId } = req.params;
    const { limit = 50 } = req.query;
    
    const accessCheck = await pool.query(
      `SELECT 1 FROM user_devices ud 
       JOIN devices d ON d.id = ud.device_id 
       WHERE ud.user_id = $1 AND d.device_id = $2`,
      [req.user.id, deviceId]
    );
    
    if (accessCheck.rows.length === 0) {
      return res.status(403).json({ error: 'Access denied' });
    }
    
    const history = await pool.query(
      `SELECT h.*, s.name as schedule_name 
       FROM energy_mode_history h
       LEFT JOIN energy_schedules s ON h.schedule_id = s.id
       WHERE h.device_id = $1 
       ORDER BY h.timestamp DESC 
       LIMIT $2`,
      [deviceId, parseInt(limit)]
    );
    
    res.json({ deviceId, count: history.rows.length, history: history.rows });
  } catch (error) {
    console.error('❌ Error fetching history:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// ============ НОВИЙ: ПЕРЕВІРКА ЛІМІТУ РОЗКЛАДІВ ============
app.get('/api/devices/:deviceId/schedules/limit', authenticateToken, async (req, res) => {
  try {
    const { deviceId } = req.params;
    
    const accessCheck = await pool.query(
      `SELECT 1 FROM user_devices ud 
       JOIN devices d ON d.id = ud.device_id 
       WHERE ud.user_id = $1 AND d.device_id = $2`,
      [req.user.id, deviceId]
    );
    
    if (accessCheck.rows.length === 0) {
      return res.status(403).json({ error: 'Access denied' });
    }
    
    const scheduleCountResult = await pool.query(
      `SELECT COUNT(*) as count FROM energy_schedules 
       WHERE device_id = $1 AND user_id = $2`,
      [deviceId, req.user.id]
    );
    
    const currentCount = parseInt(scheduleCountResult.rows[0].count);
    const remaining = MAX_SCHEDULES_PER_DEVICE - currentCount;
    const canCreate = remaining > 0;
    
    res.json({
      deviceId,
      current: currentCount,
      max: MAX_SCHEDULES_PER_DEVICE,
      remaining,
      canCreate,
      limitReached: !canCreate
    });
  } catch (error) {
    console.error('❌ Error checking schedule limit:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.get('/api/devices/:deviceId/schedules', authenticateToken, async (req, res) => {
  try {
    const { deviceId } = req.params;
    
    const accessCheck = await pool.query(
      `SELECT 1 FROM user_devices ud 
       JOIN devices d ON d.id = ud.device_id 
       WHERE ud.user_id = $1 AND d.device_id = $2`,
      [req.user.id, deviceId]
    );
    
    if (accessCheck.rows.length === 0) {
      return res.status(403).json({ error: 'Access denied' });
    }
    
    const schedules = await pool.query(
      `SELECT * FROM energy_schedules 
       WHERE device_id = $1 AND user_id = $2
       ORDER BY COALESCE(hour, start_hour), COALESCE(minute, start_minute)`,
      [deviceId, req.user.id]
    );
    
    res.json({ deviceId, count: schedules.rows.length, schedules: schedules.rows });
  } catch (error) {
    console.error('❌ Error fetching schedules:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// ============ ОНОВЛЕНИЙ: СТВОРЕННЯ РОЗКЛАДУ З ПЕРЕВІРКОЮ ЛІМІТУ ============
app.post('/api/devices/:deviceId/schedules', authenticateToken, async (req, res) => {
  const client = await pool.connect();
  
  try {
    await client.query('BEGIN');
    
    const { deviceId } = req.params;
    const { 
      name, targetMode, scheduleType = 'time', 
      hour, minute, startHour, startMinute, endHour, endMinute,
      secondaryMode, repeatType = 'once', repeatDays = null, 
      isEnabled = true, forceCreate = false 
    } = req.body;
    
    if (!name || !targetMode) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'Missing required fields: name, targetMode' });
    }
    
    if (!['solar', 'grid'].includes(targetMode) || 
        !['time', 'range'].includes(scheduleType) ||
        !['once', 'daily', 'weekly', 'weekdays', 'weekends'].includes(repeatType)) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'Invalid parameters' });
    }
    
    if (scheduleType === 'time') {
      if (hour === undefined || minute === undefined || 
          hour < 0 || hour > 23 || minute < 0 || minute > 59) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'Invalid time values for TIME schedule' });
      }
    }
    
    if (scheduleType === 'range') {
      if (startHour === undefined || startMinute === undefined || 
          endHour === undefined || endMinute === undefined ||
          startHour < 0 || startHour > 23 || startMinute < 0 || startMinute > 59 ||
          endHour < 0 || endHour > 23 || endMinute < 0 || endMinute > 59) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'Invalid time values for RANGE schedule' });
      }
      if (secondaryMode && !['solar', 'grid'].includes(secondaryMode)) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'Invalid secondary mode' });
      }
    }
    
    const accessCheck = await client.query(
      `SELECT 1 FROM user_devices ud 
       JOIN devices d ON d.id = ud.device_id 
       WHERE ud.user_id = $1 AND d.device_id = $2`,
      [req.user.id, deviceId]
    );
    
    if (accessCheck.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(403).json({ error: 'Access denied' });
    }

    // ============ ПЕРЕВІРКА ЛІМІТУ РОЗКЛАДІВ ============
    const scheduleCountResult = await client.query(
      `SELECT COUNT(*) as count FROM energy_schedules 
       WHERE device_id = $1 AND user_id = $2`,
      [deviceId, req.user.id]
    );
    
    const currentCount = parseInt(scheduleCountResult.rows[0].count);
    
    if (currentCount >= MAX_SCHEDULES_PER_DEVICE) {
      await client.query('ROLLBACK');
      return res.status(400).json({ 
        error: 'Schedule limit reached',
        message: `Досягнуто максимум розкладів (${MAX_SCHEDULES_PER_DEVICE}) для цього пристрою`,
        currentCount: currentCount,
        maxCount: MAX_SCHEDULES_PER_DEVICE,
        suggestion: 'Видаліть старі розклади перед створенням нових'
      });
    }
    // ============ КІНЕЦЬ ПЕРЕВІРКИ ============

    const conflictCheck = await detectScheduleConflicts(client, deviceId, {
      scheduleType, hour, minute, startHour, startMinute, endHour, endMinute, repeatType, repeatDays
    });

    if (conflictCheck.hasConflicts && !forceCreate) {
      await client.query('ROLLBACK');
      return res.status(409).json({ 
        error: 'Schedule conflicts detected',
        conflicts: conflictCheck.conflicts,
        canForce: true,
        message: 'Розклад конфліктує з існуючими. Встановіть forceCreate: true для примусового створення.'
      });
    }

    let schedule;
    
    if (scheduleType === 'time') {
      const nextExecution = isEnabled ? calculateNextExecution(hour, minute, repeatType, repeatDays) : null;
      schedule = await client.query(
        `INSERT INTO energy_schedules 
          (device_id, user_id, name, target_mode, schedule_type, hour, minute, repeat_type, repeat_days, is_enabled, next_execution)
        VALUES ($1, $2, $3, $4, 'time', $5, $6, $7, $8, $9, $10) RETURNING *`,
        [deviceId, req.user.id, name, targetMode, hour, minute, repeatType, repeatDays, isEnabled, nextExecution]
      );
    } else {
      const effectiveSecondaryMode = secondaryMode || (targetMode === 'solar' ? 'grid' : 'solar');
      schedule = await client.query(
        `INSERT INTO energy_schedules 
          (device_id, user_id, name, target_mode, schedule_type, start_hour, start_minute, end_hour, end_minute, secondary_mode, repeat_type, repeat_days, is_enabled)
        VALUES ($1, $2, $3, $4, 'range', $5, $6, $7, $8, $9, $10, $11, $12) RETURNING *`,
        [deviceId, req.user.id, name, targetMode, startHour, startMinute, endHour, endMinute, effectiveSecondaryMode, repeatType, repeatDays, isEnabled]
      );
    }
    
    await client.query('COMMIT');
    
    res.json({
      success: true,
      schedule: schedule.rows[0],
      conflicts: conflictCheck.conflicts.length > 0 ? conflictCheck.conflicts : undefined,
      warning: conflictCheck.hasConflicts ? 'Schedule created with conflicts' : undefined,
      schedulesInfo: {
        current: currentCount + 1,
        max: MAX_SCHEDULES_PER_DEVICE,
        remaining: MAX_SCHEDULES_PER_DEVICE - currentCount - 1
      }
    });
  } catch (error) {
    await client.query('ROLLBACK');
    console.error('❌ Error creating schedule:', error);
    res.status(500).json({ error: 'Internal server error' });
  } finally {
    client.release();
  }
});

app.put('/api/devices/:deviceId/schedules/:scheduleId', authenticateToken, async (req, res) => {
  const client = await pool.connect();

  try {
    await client.query('BEGIN');

    const { deviceId, scheduleId } = req.params;
    const { forceUpdate = false, ...updateData } = req.body;

    const current = await client.query(
      `SELECT * FROM energy_schedules 
       WHERE id = $1 AND device_id = $2 AND user_id = $3`,
      [scheduleId, deviceId, req.user.id]
    );

    if (current.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(403).json({ error: 'Access denied or schedule not found' });
    }

    const currentSchedule = current.rows[0];
    
    const finalScheduleType = updateData.scheduleType ?? currentSchedule.schedule_type;
    const finalTargetMode = updateData.targetMode ?? currentSchedule.target_mode;
    const finalRepeatType = updateData.repeatType ?? currentSchedule.repeat_type;
    const finalRepeatDays = updateData.repeatDays ?? currentSchedule.repeat_days;
    const finalIsEnabled = updateData.isEnabled ?? currentSchedule.is_enabled;
    const finalName = updateData.name ?? currentSchedule.name;

    const conflictCheck = await detectScheduleConflicts(client, deviceId, {
      scheduleType: finalScheduleType,
      hour: updateData.hour ?? currentSchedule.hour,
      minute: updateData.minute ?? currentSchedule.minute,
      startHour: updateData.startHour ?? currentSchedule.start_hour,
      startMinute: updateData.startMinute ?? currentSchedule.start_minute,
      endHour: updateData.endHour ?? currentSchedule.end_hour,
      endMinute: updateData.endMinute ?? currentSchedule.end_minute,
      repeatType: finalRepeatType,
      repeatDays: finalRepeatDays
    }, scheduleId);

    if (conflictCheck.hasConflicts && !forceUpdate) {
      await client.query('ROLLBACK');
      return res.status(409).json({ 
        error: 'Schedule conflicts detected',
        conflicts: conflictCheck.conflicts,
        canForce: true,
        message: 'Оновлення створює конфлікти. Встановіть forceUpdate: true для примусового оновлення.'
      });
    }

    let schedule;

    if (finalScheduleType === 'time') {
      const finalHour = updateData.hour ?? currentSchedule.hour;
      const finalMinute = updateData.minute ?? currentSchedule.minute;
      const nextExecution = finalIsEnabled ? calculateNextExecution(finalHour, finalMinute, finalRepeatType, finalRepeatDays) : null;

      schedule = await client.query(
        `UPDATE energy_schedules 
         SET name = $1, target_mode = $2, schedule_type = 'time', hour = $3, minute = $4,
             start_hour = NULL, start_minute = NULL, end_hour = NULL, end_minute = NULL, secondary_mode = NULL,
             repeat_type = $5, repeat_days = $6, is_enabled = $7, next_execution = $8, updated_at = CURRENT_TIMESTAMP
         WHERE id = $9 RETURNING *`,
        [finalName, finalTargetMode, finalHour, finalMinute, finalRepeatType, finalRepeatDays, finalIsEnabled, nextExecution, scheduleId]
      );
    } else {
      const finalStartHour = updateData.startHour ?? currentSchedule.start_hour;
      const finalStartMinute = updateData.startMinute ?? currentSchedule.start_minute;
      const finalEndHour = updateData.endHour ?? currentSchedule.end_hour;
      const finalEndMinute = updateData.endMinute ?? currentSchedule.end_minute;
      const finalSecondaryMode = updateData.secondaryMode ?? currentSchedule.secondary_mode ?? (finalTargetMode === 'solar' ? 'grid' : 'solar');

      schedule = await client.query(
        `UPDATE energy_schedules 
         SET name = $1, target_mode = $2, schedule_type = 'range', hour = NULL, minute = NULL,
             start_hour = $3, start_minute = $4, end_hour = $5, end_minute = $6, secondary_mode = $7,
             repeat_type = $8, repeat_days = $9, is_enabled = $10, next_execution = NULL, updated_at = CURRENT_TIMESTAMP
         WHERE id = $11 RETURNING *`,
        [finalName, finalTargetMode, finalStartHour, finalStartMinute, finalEndHour, finalEndMinute, finalSecondaryMode, finalRepeatType, finalRepeatDays, finalIsEnabled, scheduleId]
      );
    }

    await client.query('COMMIT');

    res.json({
      success: true,
      schedule: schedule.rows[0],
      conflicts: conflictCheck.conflicts.length > 0 ? conflictCheck.conflicts : undefined,
      warning: conflictCheck.hasConflicts ? 'Schedule updated with conflicts' : undefined
    });
  } catch (error) {
    await client.query('ROLLBACK');
    console.error('❌ Error updating schedule:', error);
    res.status(500).json({ error: 'Internal server error' });
  } finally {
    client.release();
  }
});

app.delete('/api/devices/:deviceId/schedules/:scheduleId', authenticateToken, async (req, res) => {
  try {
    const { deviceId, scheduleId } = req.params;
    
    const result = await pool.query(
      `DELETE FROM energy_schedules 
       WHERE id = $1 AND device_id = $2 AND user_id = $3 
       RETURNING id`,
      [scheduleId, deviceId, req.user.id]
    );
    
    if (result.rows.length === 0) {
      return res.status(403).json({ error: 'Access denied or schedule not found' });
    }
    
    res.json({ success: true });
  } catch (error) {
    console.error('❌ Error deleting schedule:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.post('/api/devices/:deviceId/schedules/check-conflicts', authenticateToken, async (req, res) => {
  const client = await pool.connect();
  
  try {
    const { deviceId } = req.params;
    const scheduleData = req.body;

    const accessCheck = await client.query(
      `SELECT 1 FROM user_devices ud 
       JOIN devices d ON d.id = ud.device_id 
       WHERE ud.user_id = $1 AND d.device_id = $2`,
      [req.user.id, deviceId]
    );
    
    if (accessCheck.rows.length === 0) {
      return res.status(403).json({ error: 'Access denied' });
    }

    const conflictCheck = await detectScheduleConflicts(client, deviceId, scheduleData);

    res.json({
      hasConflicts: conflictCheck.hasConflicts,
      conflicts: conflictCheck.conflicts,
      canCreate: !conflictCheck.hasConflicts,
      message: conflictCheck.hasConflicts ? `Знайдено ${conflictCheck.conflicts.length} конфлікт(ів)` : 'Конфліктів не знайдено'
    });
  } catch (error) {
    console.error('❌ Error checking conflicts:', error);
    res.status(500).json({ error: 'Internal server error' });
  } finally {
    client.release();
  }
});

app.get('/api/devices/:deviceId/schedules/timeline', authenticateToken, async (req, res) => {
  try {
    const { deviceId } = req.params;
    const { date = new Date().toISOString().split('T')[0] } = req.query;

    const accessCheck = await pool.query(
      `SELECT 1 FROM user_devices ud 
       JOIN devices d ON d.id = ud.device_id 
       WHERE ud.user_id = $1 AND d.device_id = $2`,
      [req.user.id, deviceId]
    );
    
    if (accessCheck.rows.length === 0) {
      return res.status(403).json({ error: 'Access denied' });
    }

    const schedules = await pool.query(
      `SELECT * FROM energy_schedules 
       WHERE device_id = $1 AND is_enabled = true
       ORDER BY COALESCE(hour, start_hour), COALESCE(minute, start_minute)`,
      [deviceId]
    );

    const timeline = Array(24 * 60).fill(null);
    const conflicts = [];
    const targetDate = new Date(date);
    const dayOfWeek = targetDate.getDay();

    for (const schedule of schedules.rows) {
      const scheduleDays = getScheduleDays(schedule.repeat_type, schedule.repeat_days);
      if (!scheduleDays.includes(dayOfWeek)) continue;

      if (schedule.schedule_type === 'time') {
        const minute = schedule.hour * 60 + schedule.minute;
        if (timeline[minute] !== null) {
          conflicts.push({
            time: `${String(schedule.hour).padStart(2, '0')}:${String(schedule.minute).padStart(2, '0')}`,
            schedules: [timeline[minute], schedule.name]
          });
        }
        timeline[minute] = schedule.name;
      } else {
        let startMinute = schedule.start_hour * 60 + schedule.start_minute;
        const endMinute = schedule.end_hour * 60 + schedule.end_minute;
        
        if (endMinute <= startMinute) {
          for (let m = startMinute; m < 24 * 60; m++) {
            if (timeline[m] !== null && timeline[m] !== schedule.name) {
              conflicts.push({
                time: `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`,
                schedules: [timeline[m], schedule.name]
              });
            }
            timeline[m] = schedule.name;
          }
          for (let m = 0; m < endMinute; m++) {
            if (timeline[m] !== null && timeline[m] !== schedule.name) {
              conflicts.push({
                time: `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`,
                schedules: [timeline[m], schedule.name]
              });
            }
            timeline[m] = schedule.name;
          }
        } else {
          for (let m = startMinute; m < endMinute; m++) {
            if (timeline[m] !== null && timeline[m] !== schedule.name) {
              conflicts.push({
                time: `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`,
                schedules: [timeline[m], schedule.name]
              });
            }
            timeline[m] = schedule.name;
          }
        }
      }
    }

    const timelineByHour = [];
    for (let h = 0; h < 24; h++) {
      const hour = { hour: h, schedules: [] };
      for (let m = 0; m < 60; m++) {
        const minute = h * 60 + m;
        if (timeline[minute]) {
          hour.schedules.push({ minute: m, schedule: timeline[minute] });
        }
      }
      timelineByHour.push(hour);
    }

    res.json({
      date,
      dayOfWeek,
      timeline: timelineByHour,
      conflicts: conflicts.length > 0 ? conflicts : undefined,
      hasConflicts: conflicts.length > 0
    });
  } catch (error) {
    console.error('❌ Error generating timeline:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.get('/api/devices/:deviceId/energy', authenticateToken, async (req, res) => {
  try {
    const { deviceId } = req.params;
    const { period = '24h', limit = 1000 } = req.query;
    
    const accessCheck = await pool.query(
      `SELECT 1 FROM user_devices ud 
       JOIN devices d ON d.id = ud.device_id 
       WHERE ud.user_id = $1 AND d.device_id = $2`,
      [req.user.id, deviceId]
    );
    
    if (accessCheck.rows.length === 0) {
      return res.status(403).json({ error: 'Access denied' });
    }
    
    let timeCondition = '';
    
    switch (period) {
      case '1h': timeCondition = `AND timestamp >= NOW() - INTERVAL '1 hour'`; break;
      case '6h': timeCondition = `AND timestamp >= NOW() - INTERVAL '6 hours'`; break;
      case '24h': timeCondition = `AND timestamp >= NOW() - INTERVAL '24 hours'`; break;
      case '7d': timeCondition = `AND timestamp >= NOW() - INTERVAL '7 days'`; break;
      case '30d': timeCondition = `AND timestamp >= NOW() - INTERVAL '30 days'`; break;
      case 'all': timeCondition = ''; break;
      default: timeCondition = `AND timestamp >= NOW() - INTERVAL '24 hours'`;
    }
    
    const result = await pool.query(
      `SELECT id, device_id, power_kw, energy_kwh, timestamp, created_at
       FROM energy_data 
       WHERE device_id = $1 ${timeCondition} 
       ORDER BY timestamp ASC 
       LIMIT $2`,
      [deviceId, parseInt(limit)]
    );
    
    const energyData = result.rows.map(row => ({
      id: row.id,
      deviceId: row.device_id,
      powerKw: parseFloat(row.power_kw),
      energyKwh: parseFloat(row.energy_kwh),
      timestamp: row.timestamp,
      createdAt: row.created_at
    }));
    
    res.json({ deviceId, period, count: energyData.length, data: energyData });
  } catch (error) {
    console.error('❌ Error fetching energy data:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.post('/api/devices/:deviceId/energy', authenticateToken, async (req, res) => {
  try {
    const { deviceId } = req.params;
    const { powerKw, energyKwh, timestamp } = req.body;
    
    const accessCheck = await pool.query(
      `SELECT 1 FROM user_devices ud 
       JOIN devices d ON d.id = ud.device_id 
       WHERE ud.user_id = $1 AND d.device_id = $2`,
      [req.user.id, deviceId]
    );
    
    if (accessCheck.rows.length === 0) {
      return res.status(403).json({ error: 'Access denied' });
    }
    
    await saveEnergyData(deviceId, powerKw, energyKwh, timestamp);
    res.json({ success: true });
  } catch (error) {
    console.error('❌ Error saving energy data:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.delete('/api/devices/:deviceId/energy', authenticateToken, async (req, res) => {
  try {
    const { deviceId } = req.params;
    
    const ownerCheck = await pool.query(
      `SELECT ud.is_owner FROM user_devices ud 
       JOIN devices d ON d.id = ud.device_id 
       WHERE ud.user_id = $1 AND d.device_id = $2`,
      [req.user.id, deviceId]
    );
    
    if (ownerCheck.rows.length === 0 || !ownerCheck.rows[0].is_owner) {
      return res.status(403).json({ error: 'Only device owner can clear energy data' });
    }
    
    const result = await pool.query('DELETE FROM energy_data WHERE device_id = $1', [deviceId]);
    res.json({ success: true, deletedCount: result.rowCount });
  } catch (error) {
    console.error('❌ Error clearing energy data:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.get('/api/devices/:deviceId/energy/stats', authenticateToken, async (req, res) => {
  try {
    const { deviceId } = req.params;
    const { period = '24h' } = req.query;
    
    const accessCheck = await pool.query(
      `SELECT 1 FROM user_devices ud 
       JOIN devices d ON d.id = ud.device_id 
       WHERE ud.user_id = $1 AND d.device_id = $2`,
      [req.user.id, deviceId]
    );
    
    if (accessCheck.rows.length === 0) {
      return res.status(403).json({ error: 'Access denied' });
    }
    
    let timeCondition = '';
    switch (period) {
      case '1h': timeCondition = `AND timestamp >= NOW() - INTERVAL '1 hour'`; break;
      case '6h': timeCondition = `AND timestamp >= NOW() - INTERVAL '6 hours'`; break;
      case '24h': timeCondition = `AND timestamp >= NOW() - INTERVAL '24 hours'`; break;
      case '7d': timeCondition = `AND timestamp >= NOW() - INTERVAL '7 days'`; break;
      case '30d': timeCondition = `AND timestamp >= NOW() - INTERVAL '30 days'`; break;
      default: timeCondition = `AND timestamp >= NOW() - INTERVAL '24 hours'`;
    }
    
    const result = await pool.query(
      `SELECT 
        COUNT(*) as total_records,
        MIN(power_kw) as min_power,
        MAX(power_kw) as max_power,
        AVG(power_kw) as avg_power,
        MIN(energy_kwh) as start_energy,
        MAX(energy_kwh) as end_energy,
        MAX(energy_kwh) - MIN(energy_kwh) as energy_generated,
        MIN(timestamp) as period_start,
        MAX(timestamp) as period_end
       FROM energy_data 
       WHERE device_id = $1 ${timeCondition}`,
      [deviceId]
    );
    
    const stats = result.rows[0];
    res.json({
      deviceId,
      period,
      stats: {
        totalRecords: parseInt(stats.total_records),
        power: {
          min: parseFloat(stats.min_power) || 0,
          max: parseFloat(stats.max_power) || 0,
          avg: parseFloat(stats.avg_power) || 0
        },
        energy: {
          start: parseFloat(stats.start_energy) || 0,
          end: parseFloat(stats.end_energy) || 0,
          generated: parseFloat(stats.energy_generated) || 0
        },
        period: {
          start: stats.period_start,
          end: stats.period_end
        }
      }
    });
  } catch (error) {
    console.error('❌ Error fetching energy stats:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.post('/api/devices', authenticateToken, async (req, res) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    
    const { deviceId, confirmationCode, name } = req.body;
    
    if (!deviceId || !confirmationCode) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'Device ID and confirmation code are required' });
    }
    
    const storedCode = deviceConfirmationCodes.get(deviceId);
    const deviceStatus = deviceStatuses.get(deviceId);
    const statusCode = deviceStatus?.confirmationCode;
    
    const isValidCode = confirmationCode === storedCode || confirmationCode === statusCode;
    
    if (!isValidCode) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'Invalid confirmation code' });
    }
    
    let deviceResult = await client.query('SELECT id FROM devices WHERE device_id = $1', [deviceId]);
    
    let deviceDbId;
    let isNewDevice = false;
    
    if (deviceResult.rows.length === 0) {
      deviceResult = await client.query(
        'INSERT INTO devices (device_id, name) VALUES ($1, $2) RETURNING id',
        [deviceId, name || `Solar Controller ${deviceId.slice(-4)}`]
      );
      deviceDbId = deviceResult.rows[0].id;
      isNewDevice = true;
    } else {
      deviceDbId = deviceResult.rows[0].id;
      if (name) {
        await client.query('UPDATE devices SET name = $1 WHERE id = $2', [name, deviceDbId]);
      }
    }
    
    const accessCheck = await client.query(
      'SELECT * FROM user_devices WHERE user_id = $1 AND device_id = $2',
      [req.user.id, deviceDbId]
    );
    
    if (accessCheck.rows.length > 0) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'You already have access to this device' });
    }
    
    await client.query(
      'INSERT INTO user_devices (user_id, device_id, is_owner) VALUES ($1, $2, $3)',
      [req.user.id, deviceDbId, isNewDevice]
    );
    
    await client.query('COMMIT');
    
    mqttClient.publish(`solar/${deviceId}/command`, JSON.stringify({
      command: 'deviceAdded',
      state: true,
      timestamp: Date.now()
    }), { qos: 1 });
    
    const fullDevice = await client.query(
      `SELECT d.*, ud.is_owner, ud.added_at FROM devices d
       JOIN user_devices ud ON d.id = ud.device_id
       WHERE d.id = $1 AND ud.user_id = $2`,
      [deviceDbId, req.user.id]
    );
    
    const device = { ...fullDevice.rows[0], status: deviceStatuses.get(deviceId) || { online: false } };
    res.json(device);
  } catch (error) {
    await client.query('ROLLBACK');
    console.error('❌ Error adding device:', error);
    res.status(500).json({ error: 'Internal server error' });
  } finally {
    client.release();
  }
});

app.post('/api/devices/:deviceId/control', authenticateToken, async (req, res) => {
  try {
    const { deviceId } = req.params;
    const { command, state } = req.body;
    
    const accessCheck = await pool.query(
      `SELECT 1 FROM user_devices ud 
       JOIN devices d ON d.id = ud.device_id 
       WHERE ud.user_id = $1 AND d.device_id = $2`,
      [req.user.id, deviceId]
    );
    
    if (accessCheck.rows.length === 0) {
      return res.status(403).json({ error: 'Access denied' });
    }
    
    mqttClient.publish(`solar/${deviceId}/command`, JSON.stringify({ 
      command, 
      state, 
      timestamp: Date.now() 
    }), { qos: 1 }, (error) => {
      if (error) {
        res.status(500).json({ error: 'Failed to send command' });
      } else {
        const currentStatus = deviceStatuses.get(deviceId) || {};
        deviceStatuses.set(deviceId, { ...currentStatus, relayState: state, lastUpdated: new Date() });
        res.json({ success: true });
      }
    });
  } catch (error) {
    console.error('❌ Error sending control command:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.delete('/api/devices/:deviceId', authenticateToken, async (req, res) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    
    const { deviceId } = req.params;
    
    const deviceResult = await pool.query('SELECT id FROM devices WHERE device_id = $1', [deviceId]);
    if (deviceResult.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Device not found' });
    }
    
    const deviceDbId = deviceResult.rows[0].id;
    
    await client.query('DELETE FROM user_devices WHERE user_id = $1 AND device_id = $2', [req.user.id, deviceDbId]);
    
    const remainingUsers = await pool.query('SELECT COUNT(*) FROM user_devices WHERE device_id = $1', [deviceDbId]);
    
    if (parseInt(remainingUsers.rows[0].count) === 0) {
      await client.query('DELETE FROM energy_data WHERE device_id = $1', [deviceId]);
      await client.query('DELETE FROM devices WHERE id = $1', [deviceDbId]);
    }
    
    await client.query('COMMIT');
    res.json({ success: true });
  } catch (error) {
    await client.query('ROLLBACK');
    console.error('❌ Error deleting device:', error);
    res.status(500).json({ error: 'Internal server error' });
  } finally {
    client.release();
  }
});

app.post('/api/devices/:deviceId/share', authenticateToken, async (req, res) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    
    const { deviceId } = req.params;
    const { email } = req.body;
    
    const ownerResult = await client.query(
      `SELECT ud.is_owner FROM user_devices ud 
       JOIN devices d ON d.id = ud.device_id 
       WHERE ud.user_id = $1 AND d.device_id = $2`,
      [req.user.id, deviceId]
    );
    
    if (ownerResult.rows.length === 0 || !ownerResult.rows[0].is_owner) {
      await client.query('ROLLBACK');
      return res.status(403).json({ error: 'Only owner can share device' });
    }
    
    const targetUser = await client.query('SELECT id FROM users WHERE email = $1', [email]);
    
    if (targetUser.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'User not found' });
    }
    
    const targetUserId = targetUser.rows[0].id;
    const deviceResult = await client.query('SELECT id FROM devices WHERE device_id = $1', [deviceId]);
    const deviceDbId = deviceResult.rows[0].id;
    
    const existingAccess = await client.query(
      'SELECT * FROM user_devices WHERE user_id = $1 AND device_id = $2',
      [targetUserId, deviceDbId]
    );
    
    if (existingAccess.rows.length > 0) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'User already has access' });
    }
    
    await client.query(
      'INSERT INTO user_devices (user_id, device_id, is_owner) VALUES ($1, $2, false)',
      [targetUserId, deviceDbId]
    );
    
    await client.query('COMMIT');
    res.json({ success: true });
  } catch (error) {
    await client.query('ROLLBACK');
    console.error('❌ Error sharing device:', error);
    res.status(500).json({ error: 'Internal server error' });
  } finally {
    client.release();
  }
});

app.get('/api/users', authenticateToken, async (req, res) => {
  try {
    const result = await pool.query(
      'SELECT id, email, name FROM users WHERE id != $1 ORDER BY name',
      [req.user.id]
    );
    res.json(result.rows);
  } catch (error) {
    console.error('❌ Error fetching users:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Debug endpoints - ONLY in development
if (!isProduction) {
  app.get('/api/debug/codes', authenticateToken, async (req, res) => {
    const codes = [];
    deviceConfirmationCodes.forEach((code, deviceId) => {
      codes.push({ deviceId, code });
    });
    
    const statuses = [];
    deviceStatuses.forEach((status, deviceId) => {
      statuses.push({
        deviceId,
        online: status.online,
        relayState: status.relayState,
        confirmationCode: status.confirmationCode,
        powerKw: status.powerKw,
        energyKwh: status.energyKwh,
        lastSeen: status.lastSeen
      });
    });
    
    try {
      const dbStats = await pool.query(`
        SELECT device_id, COUNT(*) as records_count, MIN(timestamp) as first_record,
               MAX(timestamp) as last_record, MAX(energy_kwh) as total_energy
        FROM energy_data GROUP BY device_id ORDER BY device_id
      `);
      
      const scheduleStats = await pool.query(`
        SELECT COUNT(*) as total_schedules, COUNT(*) FILTER (WHERE is_enabled = true) as enabled_schedules,
               COUNT(*) FILTER (WHERE schedule_type = 'time') as time_schedules,
               COUNT(*) FILTER (WHERE schedule_type = 'range') as range_schedules,
               COUNT(DISTINCT device_id) as devices_with_schedules
        FROM energy_schedules
      `);
      
      res.json({
        confirmationCodes: codes,
        deviceStatuses: statuses,
        mqttConnected: mqttClient.connected,
        databaseStats: dbStats.rows,
        scheduleStats: scheduleStats.rows[0],
        features: {
          dailyCleanup: { enabled: true, time: '00:00', timezone: 'Europe/Kiev' },
          energySchedules: { enabled: true, checkInterval: 'Every minute', types: ['time', 'range'] },
          conflictDetection: { enabled: true },
          scheduleLimit: { maxPerDevice: MAX_SCHEDULES_PER_DEVICE }
        }
      });
    } catch (error) {
      res.json({
        confirmationCodes: codes,
        deviceStatuses: statuses,
        mqttConnected: mqttClient.connected,
        error: error.message
      });
    }
  });
}

// Global error handler
app.use((err, req, res, next) => {
  console.error('❌ Unhandled error:', err);
  res.status(500).json({ error: 'Internal server error' });
});

// ============ PERIODIC TASKS ============

// Mark offline devices
setInterval(() => {
  const now = new Date();
  let offlineCount = 0;
  
  deviceStatuses.forEach((status, deviceId) => {
    const timeSinceLastSeen = now - status.lastSeen;
    if (timeSinceLastSeen > 30000 && status.online) {
      status.online = false;
      offlineCount++;
    }
  });
  
  if (offlineCount > 0) {
    console.log(`🔴 Marked ${offlineCount} device(s) as offline`);
  }
}, 30000);

// Clean old device statuses and confirmation codes
setInterval(() => {
  const now = Date.now();
  let clearedDevices = 0;
  let clearedCodes = 0;
  
  deviceStatuses.forEach((status, deviceId) => {
    const timeSinceLastSeen = now - new Date(status.lastSeen).getTime();
    if (timeSinceLastSeen > MAX_DEVICE_STATUS_AGE) {
      deviceStatuses.delete(deviceId);
      clearedDevices++;
      
      if (deviceConfirmationCodes.has(deviceId)) {
        deviceConfirmationCodes.delete(deviceId);
        clearedCodes++;
      }
    }
  });
  
  if (clearedDevices > 0) {
    console.log(`🧹 Cleaned ${clearedDevices} old device status(es) and ${clearedCodes} confirmation code(s)`);
  }
}, 3600000); // Every hour

// ============ DATABASE INITIALIZATION ============

async function initDatabase() {
  try {
    const result = await pool.query('SELECT NOW()');
    console.log('✅ Database connected at:', result.rows[0].now);
    
    const tables = await pool.query(
      `SELECT table_name FROM information_schema.tables WHERE table_schema = 'public'`
    );
    
    if (tables.rows.length === 0) {
      console.log('⚠️  No tables found. Run: node reset-database.js');
    } else {
      console.log('📊 Tables:', tables.rows.map(t => t.table_name).join(', '));
    }
  } catch (error) {
    console.error('❌ Database connection error:', error.message);
    process.exit(1);
  }
}

// ============ SERVER START ============

const server = app.listen(PORT, async () => {
  console.log('\n🚀 Solar Controller Backend Server - PRODUCTION');
  console.log('==================================');
  console.log(`📡 Server: http://localhost:${PORT}`);
  console.log(`🔌 MQTT: ${process.env.MQTT_HOST}:${process.env.MQTT_PORT || 1883}`);
  console.log(`🌍 Environment: ${process.env.NODE_ENV || 'development'}`);
  console.log(`📅 Features: Daily cleanup, Schedules (TIME + RANGE), Conflict detection`);
  console.log(`📊 Schedule limit: ${MAX_SCHEDULES_PER_DEVICE} per device`);
  console.log(`🔒 Security: Rate limiting, CORS, Secure auth`);
  console.log('==================================\n');
  
  await initDatabase();
});

// WebSocket proxy for MQTT
const proxy = httpProxy.createProxyServer({
  target: 'ws://localhost:9001',
  ws: true,
  changeOrigin: true
});

server.on('upgrade', (request, socket, head) => {
  if (request.url === '/mqtt' || request.url === '/mqtt/' || 
      request.url === '/ws' || request.url === '/ws/') {
    proxy.ws(request, socket, head, (error) => {
      if (error) {
        console.error('❌ WebSocket proxy error:', error);
        socket.destroy();
      }
    });
  } else {
    socket.destroy();
  }
});

proxy.on('error', (err) => console.error('❌ Proxy error:', err));

// ============ GRACEFUL SHUTDOWN ============

process.on('SIGTERM', () => {
  console.log('\n⚠️  SIGTERM received, shutting down gracefully...');
  
  server.close(() => {
    console.log('✅ HTTP server closed');
    
    mqttClient.end(() => {
      console.log('✅ MQTT connection closed');
      
      pool.end(() => {
        console.log('✅ Database pool closed');
        process.exit(0);
      });
    });
  });
  
  setTimeout(() => {
    console.error('⚠️  Forcing shutdown after timeout');
    process.exit(1);
  }, 10000);
});

process.on('SIGINT', () => {
  console.log('\n⚠️  SIGINT received');
  mqttClient.end();
  pool.end();
  process.exit(0);
});

process.on('uncaughtException', (error) => {
  console.error('❌ Uncaught Exception:', error);
  // In production, send to monitoring service
  process.exit(1);
});

process.on('unhandledRejection', (reason, promise) => {
  console.error('❌ Unhandled Rejection at:', promise, 'reason:', reason);
  // In production, send to monitoring service
});

console.log('✅ Server initialization complete');
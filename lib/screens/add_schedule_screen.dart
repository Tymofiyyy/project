// lib/screens/add_schedule_screen.dart
// ПОВНА ВЕРСІЯ З БЛОКУВАННЯМ КОНФЛІКТІВ ТА ПЕРЕВІРКОЮ ЛІМІТУ

import 'package:flutter/material.dart';
import 'package:provider/provider.dart';
import '../models/device.dart';
import '../models/energy_schedule.dart';
import '../providers/energy_provider.dart';
import '../providers/auth_provider.dart';
import '../services/api_service.dart';

class AddScheduleScreen extends StatefulWidget {
  final Device device;
  final EnergySchedule? schedule;

  const AddScheduleScreen({
    super.key,
    required this.device,
    this.schedule,
  });

  @override
  State<AddScheduleScreen> createState() => _AddScheduleScreenState();
}

class _AddScheduleScreenState extends State<AddScheduleScreen> {
  final _formKey = GlobalKey<FormState>();
  final _nameController = TextEditingController();

  ScheduleType _scheduleType = ScheduleType.time;
  TimeOfDay _selectedTime = TimeOfDay.now();
  TimeOfDay _startTime = const TimeOfDay(hour: 8, minute: 0);
  TimeOfDay _endTime = const TimeOfDay(hour: 20, minute: 0);
  String _secondaryMode = 'grid';
  String _targetMode = 'solar';
  ScheduleRepeatType _repeatType = ScheduleRepeatType.daily;
  Set<int> _selectedWeekDays = {};
  bool _isEnabled = true;
  bool _isLoading = false;
  bool _isCheckingLimit = true;

  // Для відображення конфліктів
  List<Map<String, dynamic>> _conflicts = [];
  bool _showConflicts = false;

  // Інформація про ліміт
  ScheduleLimitInfo? _limitInfo;

  bool get _isEditing => widget.schedule != null;

  @override
  void initState() {
    super.initState();
    _loadLimitInfo();

    if (_isEditing) {
      final schedule = widget.schedule!;
      _nameController.text = schedule.name;
      _targetMode = schedule.targetMode;
      _repeatType = ScheduleRepeatType.fromString(schedule.repeatType);
      _selectedWeekDays = schedule.repeatDays?.toSet() ?? {};
      _isEnabled = schedule.isEnabled;
      _scheduleType = ScheduleType.fromString(schedule.scheduleType);

      if (schedule.isTimeSchedule) {
        _selectedTime = TimeOfDay(
          hour: schedule.hour ?? 0,
          minute: schedule.minute ?? 0,
        );
      } else if (schedule.isRangeSchedule) {
        _startTime = TimeOfDay(
          hour: schedule.startHour ?? 8,
          minute: schedule.startMinute ?? 0,
        );
        _endTime = TimeOfDay(
          hour: schedule.endHour ?? 20,
          minute: schedule.endMinute ?? 0,
        );
        _secondaryMode = schedule.secondaryMode ??
            (schedule.targetMode == 'solar' ? 'grid' : 'solar');
      }
    }
  }

  Future<void> _loadLimitInfo() async {
    setState(() => _isCheckingLimit = true);

    final energyProvider = context.read<EnergyProvider>();
    final limitInfo =
        await energyProvider.loadScheduleLimit(widget.device.deviceId);

    if (mounted) {
      setState(() {
        _limitInfo = limitInfo;
        _isCheckingLimit = false;
      });

      // Якщо ліміт досягнуто і це не редагування - показати попередження
      if (limitInfo != null && !limitInfo.canCreate && !_isEditing) {
        _showLimitReachedAndClose();
      }
    }
  }

  void _showLimitReachedAndClose() {
    showDialog(
      context: context,
      barrierDismissible: false,
      builder: (context) => AlertDialog(
        title: Row(
          children: [
            Icon(Icons.block, color: Colors.red[700]),
            const SizedBox(width: 8),
            const Expanded(child: Text('Ліміт досягнуто')),
          ],
        ),
        content: Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Text(
              'Ви досягли максимальної кількості розкладів (${_limitInfo?.max ?? 3}) для цього пристрою.',
            ),
            const SizedBox(height: 16),
            Container(
              padding: const EdgeInsets.all(12),
              decoration: BoxDecoration(
                color: Colors.orange[50],
                borderRadius: BorderRadius.circular(8),
              ),
              child: Row(
                children: [
                  Icon(Icons.lightbulb, color: Colors.orange[700], size: 20),
                  const SizedBox(width: 8),
                  Expanded(
                    child: Text(
                      'Видаліть старі розклади, щоб створити нові.',
                      style: TextStyle(fontSize: 13, color: Colors.orange[700]),
                    ),
                  ),
                ],
              ),
            ),
          ],
        ),
        actions: [
          ElevatedButton(
            onPressed: () {
              Navigator.pop(context); // Закрити діалог
              Navigator.pop(context); // Повернутись на попередній екран
            },
            style: ElevatedButton.styleFrom(
              backgroundColor: const Color(0xFF3B82F6),
              foregroundColor: Colors.white,
            ),
            child: const Text('Зрозуміло'),
          ),
        ],
      ),
    );
  }

  @override
  void dispose() {
    _nameController.dispose();
    super.dispose();
  }

  // ГОЛОВНА ФУНКЦІЯ ПЕРЕВІРКИ КОНФЛІКТІВ
  Future<bool> _checkForConflicts() async {
    final energyProvider = context.read<EnergyProvider>();

    final schedule = _buildScheduleObject();

    final result = await energyProvider.checkScheduleConflicts(
      widget.device.deviceId,
      schedule,
    );

    if (result != null &&
        result.containsKey('hasConflicts') &&
        result['hasConflicts'] == true) {
      setState(() {
        _conflicts = (result['conflicts'] as List).cast<Map<String, dynamic>>();
        _showConflicts = true;
      });
      return false;
    }

    return true;
  }

  EnergySchedule _buildScheduleObject() {
    final authProvider = context.read<AuthProvider>();

    int userId;
    if (authProvider.user!.id is int) {
      userId = authProvider.user!.id as int;
    } else if (authProvider.user!.id is String) {
      userId = int.parse(authProvider.user!.id as String);
    } else {
      userId = int.parse(authProvider.user!.id.toString());
    }

    List<int>? repeatDaysList;
    if (_repeatType == ScheduleRepeatType.weekly) {
      repeatDaysList = _selectedWeekDays.toList();
      repeatDaysList.sort();
    }

    return EnergySchedule(
      id: _isEditing ? widget.schedule!.id : null,
      deviceId: widget.device.deviceId,
      userId: userId,
      name: _nameController.text.trim(),
      targetMode: _targetMode,
      scheduleType: _scheduleType.value,
      hour: _scheduleType == ScheduleType.time ? _selectedTime.hour : null,
      minute: _scheduleType == ScheduleType.time ? _selectedTime.minute : null,
      startHour: _scheduleType == ScheduleType.range ? _startTime.hour : null,
      startMinute:
          _scheduleType == ScheduleType.range ? _startTime.minute : null,
      endHour: _scheduleType == ScheduleType.range ? _endTime.hour : null,
      endMinute: _scheduleType == ScheduleType.range ? _endTime.minute : null,
      secondaryMode:
          _scheduleType == ScheduleType.range ? _secondaryMode : null,
      repeatType: _repeatType.value,
      repeatDays: repeatDaysList,
      isEnabled: _isEnabled,
    );
  }

  Future<void> _saveSchedule({bool forceCreate = false}) async {
    if (!_formKey.currentState!.validate()) return;

    if (_repeatType == ScheduleRepeatType.weekly && _selectedWeekDays.isEmpty) {
      ScaffoldMessenger.of(context).showSnackBar(
        const SnackBar(
          content: Text('Виберіть хоча б один день тижня'),
          backgroundColor: Colors.orange,
        ),
      );
      return;
    }

    // КРОК 1: Перевірка конфліктів (якщо не форсуємо створення)
    if (!forceCreate && !_isEditing) {
      final hasConflicts = !await _checkForConflicts();
      if (hasConflicts) {
        // Показуємо діалог з конфліктами
        _showConflictDialog();
        return;
      }
    }

    setState(() => _isLoading = true);

    final energyProvider = context.read<EnergyProvider>();
    final schedule = _buildScheduleObject();

    bool success;
    try {
      if (_isEditing) {
        success = await energyProvider.updateSchedule(
          widget.device.deviceId,
          widget.schedule!.id!,
          schedule,
          forceUpdate: forceCreate,
        );
      } else {
        success = await energyProvider.createSchedule(
          widget.device.deviceId,
          schedule,
          forceCreate: forceCreate,
        );
      }

      if (mounted) {
        setState(() => _isLoading = false);

        if (success) {
          ScaffoldMessenger.of(context).showSnackBar(
            SnackBar(
              content: Text(
                  _isEditing ? '✅ Розклад оновлено' : '✅ Розклад створено'),
              backgroundColor: Colors.green,
            ),
          );
          Navigator.pop(context, true);
        } else {
          ScaffoldMessenger.of(context).showSnackBar(
            SnackBar(
              content:
                  Text(energyProvider.error ?? 'Помилка збереження розкладу'),
              backgroundColor: Colors.red,
            ),
          );
        }
      }
    } on ScheduleLimitException catch (e) {
      // Обробка досягнення ліміту
      if (mounted) {
        setState(() => _isLoading = false);
        _showLimitExceededDialog(e);
      }
    } on ScheduleConflictException catch (e) {
      // Обробка конфлікту
      if (mounted) {
        setState(() {
          _isLoading = false;
          _conflicts = e.conflicts;
          _showConflicts = true;
        });
        _showConflictDialog();
      }
    } catch (e) {
      if (mounted) {
        setState(() => _isLoading = false);
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(
            content: Text('Помилка: $e'),
            backgroundColor: Colors.red,
          ),
        );
      }
    }
  }

  void _showLimitExceededDialog(ScheduleLimitException e) {
    showDialog(
      context: context,
      builder: (context) => AlertDialog(
        title: Row(
          children: [
            Icon(Icons.block, color: Colors.red[700]),
            const SizedBox(width: 8),
            const Expanded(child: Text('Ліміт досягнуто')),
          ],
        ),
        content: Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Text(e.message),
            const SizedBox(height: 16),
            Container(
              padding: const EdgeInsets.all(12),
              decoration: BoxDecoration(
                color: Colors.red[50],
                borderRadius: BorderRadius.circular(8),
                border: Border.all(color: Colors.red[200]!),
              ),
              child: Row(
                children: [
                  Icon(Icons.info_outline, color: Colors.red[700], size: 20),
                  const SizedBox(width: 8),
                  Expanded(
                    child: Text(
                      'Поточно: ${e.currentCount}/${e.maxCount} розкладів',
                      style: TextStyle(
                        color: Colors.red[700],
                        fontWeight: FontWeight.w600,
                      ),
                    ),
                  ),
                ],
              ),
            ),
            const SizedBox(height: 12),
            Text(
              'Видаліть старі розклади, щоб створити нові.',
              style: TextStyle(fontSize: 13, color: Colors.grey[600]),
            ),
          ],
        ),
        actions: [
          TextButton(
            onPressed: () => Navigator.pop(context),
            child: const Text('Зрозуміло'),
          ),
        ],
      ),
    );
  }

  void _showConflictDialog() {
    showDialog(
      context: context,
      barrierDismissible: false,
      builder: (context) => AlertDialog(
        title: Row(
          children: [
            Icon(Icons.warning, color: Colors.orange[700]),
            const SizedBox(width: 8),
            const Expanded(
              child: Text('Конфлікт розкладів!'),
            ),
          ],
        ),
        content: SingleChildScrollView(
          child: Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              const Text(
                'Новий розклад конфліктує з існуючими:',
                style: TextStyle(fontWeight: FontWeight.bold),
              ),
              const SizedBox(height: 16),
              ..._conflicts.map((conflict) => _buildConflictItem(conflict)),
              const SizedBox(height: 16),
              Container(
                padding: const EdgeInsets.all(12),
                decoration: BoxDecoration(
                  color: Colors.red[50],
                  borderRadius: BorderRadius.circular(8),
                  border: Border.all(color: Colors.red[200]!),
                ),
                child: Row(
                  children: [
                    Icon(Icons.block, color: Colors.red[700], size: 20),
                    const SizedBox(width: 8),
                    Expanded(
                      child: Text(
                        'Створення ЗАБОРОНЕНО через конфлікти',
                        style: TextStyle(
                          color: Colors.red[700],
                          fontWeight: FontWeight.w600,
                          fontSize: 13,
                        ),
                      ),
                    ),
                  ],
                ),
              ),
              const SizedBox(height: 12),
              Text(
                'Будь ласка, змініть час або видаліть конфліктні розклади.',
                style: TextStyle(
                  fontSize: 12,
                  color: Colors.grey[600],
                ),
              ),
            ],
          ),
        ),
        actions: [
          TextButton(
            onPressed: () {
              Navigator.pop(context);
              setState(() {
                _showConflicts = false;
                _conflicts = [];
              });
            },
            child: const Text('Зрозуміло'),
          ),
        ],
      ),
    );
  }

  Widget _buildConflictItem(Map<String, dynamic> conflict) {
    final type = conflict['type'] as String;
    final existingName = conflict['existingName'] as String;
    final message = conflict['message'] as String;

    IconData icon;
    Color color;

    switch (type) {
      case 'TIME_EXACT_MATCH':
        icon = Icons.access_time;
        color = Colors.red;
        break;
      case 'TIME_IN_RANGE':
        icon = Icons.event_busy;
        color = Colors.orange;
        break;
      case 'RANGE_CONTAINS_TIME':
        icon = Icons.timeline;
        color = Colors.orange;
        break;
      case 'RANGE_OVERLAP':
        icon = Icons.compare_arrows;
        color = Colors.red;
        break;
      default:
        icon = Icons.error;
        color = Colors.grey;
    }

    return Container(
      margin: const EdgeInsets.only(bottom: 8),
      padding: const EdgeInsets.all(12),
      decoration: BoxDecoration(
        color: color.withOpacity(0.1),
        borderRadius: BorderRadius.circular(8),
        border: Border.all(color: color.withOpacity(0.3)),
      ),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Icon(icon, color: color, size: 20),
          const SizedBox(width: 12),
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(
                  existingName,
                  style: TextStyle(
                    fontWeight: FontWeight.bold,
                    color: color,
                  ),
                ),
                const SizedBox(height: 4),
                Text(
                  message,
                  style: const TextStyle(fontSize: 12),
                ),
                if (conflict.containsKey('time'))
                  Text(
                    'Час: ${conflict['time']}',
                    style: TextStyle(fontSize: 11, color: Colors.grey[600]),
                  ),
                if (conflict.containsKey('range'))
                  Text(
                    'Діапазон: ${conflict['range']}',
                    style: TextStyle(fontSize: 11, color: Colors.grey[600]),
                  ),
                if (conflict.containsKey('overlapPeriod'))
                  Text(
                    'Перекриття: ${conflict['overlapPeriod']}',
                    style: TextStyle(fontSize: 11, color: Colors.grey[600]),
                  ),
              ],
            ),
          ),
        ],
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    // Показуємо завантаження поки перевіряємо ліміт
    if (_isCheckingLimit) {
      return Scaffold(
        appBar: AppBar(
          title: Text(_isEditing ? 'Редагувати розклад' : 'Новий розклад'),
          backgroundColor: const Color(0xFF3B82F6),
          foregroundColor: Colors.white,
        ),
        body: const Center(
          child: Column(
            mainAxisAlignment: MainAxisAlignment.center,
            children: [
              CircularProgressIndicator(),
              SizedBox(height: 16),
              Text('Перевірка ліміту розкладів...'),
            ],
          ),
        ),
      );
    }

    return Scaffold(
      appBar: AppBar(
        title: Text(_isEditing ? 'Редагувати розклад' : 'Новий розклад'),
        backgroundColor: const Color(0xFF3B82F6),
        foregroundColor: Colors.white,
      ),
      body: Form(
        key: _formKey,
        child: ListView(
          padding: const EdgeInsets.all(16),
          children: [
            // Інформація про ліміт (тільки при створенні)
            if (!_isEditing && _limitInfo != null) _buildLimitInfoCard(),

            // Попередження про конфлікти
            if (_showConflicts && _conflicts.isNotEmpty)
              Container(
                margin: const EdgeInsets.only(bottom: 16),
                padding: const EdgeInsets.all(16),
                decoration: BoxDecoration(
                  color: Colors.red[50],
                  borderRadius: BorderRadius.circular(12),
                  border: Border.all(color: Colors.red[200]!),
                ),
                child: Column(
                  children: [
                    Row(
                      children: [
                        Icon(Icons.warning, color: Colors.red[700]),
                        const SizedBox(width: 8),
                        Expanded(
                          child: Text(
                            'Знайдено ${_conflicts.length} конфлікт(ів)',
                            style: TextStyle(
                              fontWeight: FontWeight.bold,
                              color: Colors.red[700],
                            ),
                          ),
                        ),
                      ],
                    ),
                    const SizedBox(height: 8),
                    Text(
                      'Змініть параметри розкладу для уникнення конфліктів',
                      style: TextStyle(fontSize: 12, color: Colors.red[700]),
                    ),
                  ],
                ),
              ),

            // Назва розкладу
            TextFormField(
              controller: _nameController,
              decoration: const InputDecoration(
                labelText: 'Назва розкладу',
                hintText: 'наприклад: Денний режим',
                prefixIcon: Icon(Icons.edit),
                border: OutlineInputBorder(),
              ),
              validator: (value) {
                if (value == null || value.isEmpty) {
                  return 'Введіть назву розкладу';
                }
                return null;
              },
            ),

            const SizedBox(height: 24),

            // Тип розкладу
            const Text(
              'Тип розкладу',
              style: TextStyle(
                fontSize: 16,
                fontWeight: FontWeight.w600,
              ),
            ),
            const SizedBox(height: 12),
            Row(
              children: [
                Expanded(
                  child: _ScheduleTypeCard(
                    icon: Icons.access_time,
                    label: 'Конкретний час',
                    description: 'Перемикання о заданий час',
                    isSelected: _scheduleType == ScheduleType.time,
                    onTap: () {
                      setState(() {
                        _scheduleType = ScheduleType.time;
                        _showConflicts = false;
                        _conflicts = [];
                      });
                    },
                  ),
                ),
                const SizedBox(width: 12),
                Expanded(
                  child: _ScheduleTypeCard(
                    icon: Icons.date_range,
                    label: 'Діапазон',
                    description: 'Режим в проміжку часу',
                    isSelected: _scheduleType == ScheduleType.range,
                    onTap: () {
                      setState(() {
                        _scheduleType = ScheduleType.range;
                        _showConflicts = false;
                        _conflicts = [];
                      });
                    },
                  ),
                ),
              ],
            ),

            const SizedBox(height: 24),

            // Вибір режиму енергії
            Text(
              _scheduleType == ScheduleType.time
                  ? 'Режим енергії'
                  : 'Режим в діапазоні',
              style: const TextStyle(
                fontSize: 16,
                fontWeight: FontWeight.w600,
              ),
            ),
            const SizedBox(height: 12),
            Row(
              children: [
                Expanded(
                  child: _ModeCard(
                    icon: Icons.wb_sunny,
                    label: 'Сонячна',
                    color: Colors.orange,
                    isSelected: _targetMode == 'solar',
                    onTap: () => setState(() {
                      _targetMode = 'solar';
                      if (_scheduleType == ScheduleType.range) {
                        _secondaryMode = 'grid';
                      }
                      _showConflicts = false;
                      _conflicts = [];
                    }),
                  ),
                ),
                const SizedBox(width: 12),
                Expanded(
                  child: _ModeCard(
                    icon: Icons.location_city,
                    label: 'Міська',
                    color: Colors.blue,
                    isSelected: _targetMode == 'grid',
                    onTap: () => setState(() {
                      _targetMode = 'grid';
                      if (_scheduleType == ScheduleType.range) {
                        _secondaryMode = 'solar';
                      }
                      _showConflicts = false;
                      _conflicts = [];
                    }),
                  ),
                ),
              ],
            ),

            const SizedBox(height: 24),

            // Вибір часу
            if (_scheduleType == ScheduleType.time) ...[
              const Text(
                'Час виконання',
                style: TextStyle(
                  fontSize: 16,
                  fontWeight: FontWeight.w600,
                ),
              ),
              const SizedBox(height: 12),
              _buildTimeSelector(
                time: _selectedTime,
                label: 'Час перемикання',
                onTap: () => _selectTime(isStart: true),
              ),
            ] else ...[
              const Text(
                'Діапазон часу',
                style: TextStyle(
                  fontSize: 16,
                  fontWeight: FontWeight.w600,
                ),
              ),
              const SizedBox(height: 8),
              Text(
                'В цьому діапазоні буде ${_targetMode == 'solar' ? 'сонячна' : 'міська'} енергія',
                style: TextStyle(
                  fontSize: 13,
                  color: Colors.grey[600],
                ),
              ),
              const SizedBox(height: 12),
              Row(
                children: [
                  Expanded(
                    child: _buildTimeSelector(
                      time: _startTime,
                      label: 'Початок',
                      icon: Icons.play_arrow,
                      onTap: () => _selectTime(isStart: true),
                    ),
                  ),
                  Padding(
                    padding: const EdgeInsets.symmetric(horizontal: 8),
                    child: Icon(Icons.arrow_forward, color: Colors.grey[400]),
                  ),
                  Expanded(
                    child: _buildTimeSelector(
                      time: _endTime,
                      label: 'Кінець',
                      icon: Icons.stop,
                      onTap: () => _selectTime(isStart: false),
                    ),
                  ),
                ],
              ),
              const SizedBox(height: 16),
              Container(
                padding: const EdgeInsets.all(16),
                decoration: BoxDecoration(
                  color: Colors.grey[100],
                  borderRadius: BorderRadius.circular(12),
                  border: Border.all(color: Colors.grey[300]!),
                ),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Row(
                      children: [
                        Icon(Icons.swap_horiz, color: Colors.grey[700]),
                        const SizedBox(width: 8),
                        const Text(
                          'Поза діапазоном:',
                          style: TextStyle(
                            fontSize: 14,
                            fontWeight: FontWeight.w600,
                          ),
                        ),
                      ],
                    ),
                    const SizedBox(height: 12),
                    Row(
                      children: [
                        Expanded(
                          child: _SmallModeCard(
                            icon: Icons.wb_sunny,
                            label: 'Сонячна',
                            color: Colors.orange,
                            isSelected: _secondaryMode == 'solar',
                            onTap: () => setState(() {
                              _secondaryMode = 'solar';
                              _showConflicts = false;
                              _conflicts = [];
                            }),
                          ),
                        ),
                        const SizedBox(width: 8),
                        Expanded(
                          child: _SmallModeCard(
                            icon: Icons.location_city,
                            label: 'Міська',
                            color: Colors.blue,
                            isSelected: _secondaryMode == 'grid',
                            onTap: () => setState(() {
                              _secondaryMode = 'grid';
                              _showConflicts = false;
                              _conflicts = [];
                            }),
                          ),
                        ),
                      ],
                    ),
                  ],
                ),
              ),
            ],

            const SizedBox(height: 24),

            // Тип повторення
            const Text(
              'Повторення',
              style: TextStyle(
                fontSize: 16,
                fontWeight: FontWeight.w600,
              ),
            ),
            const SizedBox(height: 12),
            ...ScheduleRepeatType.values.map((type) {
              return RadioListTile<ScheduleRepeatType>(
                value: type,
                groupValue: _repeatType,
                onChanged: (value) {
                  setState(() {
                    _repeatType = value!;
                    if (_repeatType != ScheduleRepeatType.weekly) {
                      _selectedWeekDays.clear();
                    }
                    _showConflicts = false;
                    _conflicts = [];
                  });
                },
                title: Text(type.displayName),
                activeColor: const Color(0xFF3B82F6),
              );
            }),

            // Вибір днів тижня
            if (_repeatType == ScheduleRepeatType.weekly) ...[
              const SizedBox(height: 12),
              const Text(
                'Виберіть дні тижня:',
                style: TextStyle(
                  fontSize: 14,
                  fontWeight: FontWeight.w500,
                ),
              ),
              const SizedBox(height: 8),
              Wrap(
                spacing: 8,
                runSpacing: 8,
                children: [
                  _WeekDayChip(
                      label: 'Пн',
                      day: 1,
                      isSelected: _selectedWeekDays.contains(1),
                      onTap: () => _toggleWeekDay(1)),
                  _WeekDayChip(
                      label: 'Вт',
                      day: 2,
                      isSelected: _selectedWeekDays.contains(2),
                      onTap: () => _toggleWeekDay(2)),
                  _WeekDayChip(
                      label: 'Ср',
                      day: 3,
                      isSelected: _selectedWeekDays.contains(3),
                      onTap: () => _toggleWeekDay(3)),
                  _WeekDayChip(
                      label: 'Чт',
                      day: 4,
                      isSelected: _selectedWeekDays.contains(4),
                      onTap: () => _toggleWeekDay(4)),
                  _WeekDayChip(
                      label: 'Пт',
                      day: 5,
                      isSelected: _selectedWeekDays.contains(5),
                      onTap: () => _toggleWeekDay(5)),
                  _WeekDayChip(
                      label: 'Сб',
                      day: 6,
                      isSelected: _selectedWeekDays.contains(6),
                      onTap: () => _toggleWeekDay(6)),
                  _WeekDayChip(
                      label: 'Нд',
                      day: 0,
                      isSelected: _selectedWeekDays.contains(0),
                      onTap: () => _toggleWeekDay(0)),
                ],
              ),
            ],

            const SizedBox(height: 24),

            // Увімкнений/вимкнений
            SwitchListTile(
              value: _isEnabled,
              onChanged: (value) => setState(() => _isEnabled = value),
              title: const Text('Активний розклад'),
              subtitle: Text(
                _isEnabled
                    ? 'Розклад буде виконуватись автоматично'
                    : 'Розклад не буде виконуватись',
              ),
              activeColor: const Color(0xFF3B82F6),
            ),

            const SizedBox(height: 32),

            // Кнопка збереження
            ElevatedButton(
              onPressed: _isLoading ? null : () => _saveSchedule(),
              style: ElevatedButton.styleFrom(
                backgroundColor: const Color(0xFF3B82F6),
                foregroundColor: Colors.white,
                padding: const EdgeInsets.symmetric(vertical: 16),
                shape: RoundedRectangleBorder(
                  borderRadius: BorderRadius.circular(8),
                ),
              ),
              child: _isLoading
                  ? const Row(
                      mainAxisAlignment: MainAxisAlignment.center,
                      children: [
                        SizedBox(
                          width: 20,
                          height: 20,
                          child: CircularProgressIndicator(
                            strokeWidth: 2,
                            valueColor:
                                AlwaysStoppedAnimation<Color>(Colors.white),
                          ),
                        ),
                        SizedBox(width: 12),
                        Text('Збереження...',
                            style: TextStyle(
                                fontSize: 16, fontWeight: FontWeight.w600)),
                      ],
                    )
                  : Text(
                      _isEditing ? 'Оновити розклад' : 'Створити розклад',
                      style: const TextStyle(
                          fontSize: 16, fontWeight: FontWeight.w600),
                    ),
            ),

            const SizedBox(height: 16),

            // Інформаційна картка
            _buildInfoCard(),
          ],
        ),
      ),
    );
  }

  Widget _buildLimitInfoCard() {
    if (_limitInfo == null) return const SizedBox.shrink();

    final remaining = _limitInfo!.remaining;
    final current = _limitInfo!.current;
    final max = _limitInfo!.max;

    Color color;
    IconData icon;

    if (remaining == 1) {
      color = Colors.orange;
      icon = Icons.warning_amber;
    } else if (remaining == 0) {
      color = Colors.red;
      icon = Icons.block;
    } else {
      color = Colors.green;
      icon = Icons.check_circle_outline;
    }

    return Container(
      margin: const EdgeInsets.only(bottom: 16),
      padding: const EdgeInsets.all(12),
      decoration: BoxDecoration(
        color: color.withOpacity(0.1),
        borderRadius: BorderRadius.circular(12),
        border: Border.all(color: color.withOpacity(0.3)),
      ),
      child: Row(
        children: [
          Icon(icon, color: color, size: 24),
          const SizedBox(width: 12),
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(
                  remaining > 0
                      ? 'Можна створити ще $remaining розклад(ів)'
                      : 'Ліміт розкладів досягнуто',
                  style: TextStyle(
                    fontWeight: FontWeight.w600,
                    color: color,
                  ),
                ),
                Text(
                  'Використано: $current / $max',
                  style: TextStyle(
                    fontSize: 12,
                    color: color.withOpacity(0.8),
                  ),
                ),
              ],
            ),
          ),
        ],
      ),
    );
  }

  Widget _buildTimeSelector({
    required TimeOfDay time,
    required String label,
    IconData? icon,
    required VoidCallback onTap,
  }) {
    return InkWell(
      onTap: onTap,
      borderRadius: BorderRadius.circular(12),
      child: Container(
        padding: const EdgeInsets.all(16),
        decoration: BoxDecoration(
          border: Border.all(color: Colors.grey.shade300),
          borderRadius: BorderRadius.circular(12),
        ),
        child: Row(
          children: [
            Icon(icon ?? Icons.access_time, size: 28, color: Colors.grey[700]),
            const SizedBox(width: 12),
            Expanded(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Text(
                    label,
                    style: TextStyle(fontSize: 12, color: Colors.grey[600]),
                  ),
                  const SizedBox(height: 4),
                  Text(
                    time.format(context),
                    style: const TextStyle(
                        fontSize: 24, fontWeight: FontWeight.bold),
                  ),
                ],
              ),
            ),
          ],
        ),
      ),
    );
  }

  Widget _buildInfoCard() {
    final String infoText;
    if (_scheduleType == ScheduleType.time) {
      infoText = '• Розклад спрацює о ${_selectedTime.format(context)}\n'
          '• Режим перемкнеться на ${_targetMode == 'solar' ? 'сонячну' : 'міську'} енергію\n'
          '• Працює навіть коли телефон виключений\n'
          '• Конфлікти з іншими розкладами ЗАБОРОНЕНІ\n'
          '• Максимум ${_limitInfo?.max ?? 3} розклади на пристрій';
    } else {
      infoText =
          '• З ${_startTime.format(context)} до ${_endTime.format(context)} - ${_targetMode == 'solar' ? 'сонячна' : 'міська'}\n'
          '• В інший час - ${_secondaryMode == 'solar' ? 'сонячна' : 'міська'}\n'
          '• Автоматичне перемикання на межах діапазону\n'
          '• Конфлікти з іншими розкладами ЗАБОРОНЕНІ\n'
          '• Максимум ${_limitInfo?.max ?? 3} розклади на пристрій';
    }

    return Card(
      color: Colors.blue[50],
      child: Padding(
        padding: const EdgeInsets.all(16),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Row(
              children: [
                Icon(Icons.info_outline, color: Colors.blue[700]),
                const SizedBox(width: 8),
                Text(
                  'Як це працює?',
                  style: TextStyle(
                      fontWeight: FontWeight.bold, color: Colors.blue[700]),
                ),
              ],
            ),
            const SizedBox(height: 8),
            Text(
              infoText,
              style: TextStyle(fontSize: 12, color: Colors.blue[700]),
            ),
          ],
        ),
      ),
    );
  }

  Future<void> _selectTime({required bool isStart}) async {
    final TimeOfDay initialTime;
    if (_scheduleType == ScheduleType.time) {
      initialTime = _selectedTime;
    } else {
      initialTime = isStart ? _startTime : _endTime;
    }

    final TimeOfDay? picked = await showTimePicker(
      context: context,
      initialTime: initialTime,
      builder: (context, child) {
        return Theme(
          data: Theme.of(context).copyWith(
            colorScheme: const ColorScheme.light(primary: Color(0xFF3B82F6)),
          ),
          child: child!,
        );
      },
    );

    if (picked != null) {
      setState(() {
        if (_scheduleType == ScheduleType.time) {
          _selectedTime = picked;
        } else {
          if (isStart) {
            _startTime = picked;
          } else {
            _endTime = picked;
          }
        }
        _showConflicts = false;
        _conflicts = [];
      });
    }
  }

  void _toggleWeekDay(int day) {
    setState(() {
      if (_selectedWeekDays.contains(day)) {
        _selectedWeekDays.remove(day);
      } else {
        _selectedWeekDays.add(day);
      }
      _showConflicts = false;
      _conflicts = [];
    });
  }
}

// === ДОПОМІЖНІ ВІДЖЕТИ ===

class _ScheduleTypeCard extends StatelessWidget {
  final IconData icon;
  final String label;
  final String description;
  final bool isSelected;
  final VoidCallback onTap;

  const _ScheduleTypeCard({
    required this.icon,
    required this.label,
    required this.description,
    required this.isSelected,
    required this.onTap,
  });

  @override
  Widget build(BuildContext context) {
    return InkWell(
      onTap: onTap,
      borderRadius: BorderRadius.circular(12),
      child: Container(
        padding: const EdgeInsets.all(16),
        decoration: BoxDecoration(
          color: isSelected
              ? const Color(0xFF3B82F6).withOpacity(0.1)
              : Colors.white,
          border: Border.all(
            color: isSelected ? const Color(0xFF3B82F6) : Colors.grey.shade300,
            width: isSelected ? 2 : 1,
          ),
          borderRadius: BorderRadius.circular(12),
        ),
        child: Column(
          children: [
            Icon(
              icon,
              size: 32,
              color: isSelected ? const Color(0xFF3B82F6) : Colors.grey,
            ),
            const SizedBox(height: 8),
            Text(
              label,
              style: TextStyle(
                fontSize: 14,
                fontWeight: isSelected ? FontWeight.bold : FontWeight.normal,
                color: isSelected ? const Color(0xFF3B82F6) : Colors.grey[700],
              ),
              textAlign: TextAlign.center,
            ),
            const SizedBox(height: 4),
            Text(
              description,
              style: TextStyle(
                fontSize: 10,
                color: Colors.grey[500],
              ),
              textAlign: TextAlign.center,
            ),
          ],
        ),
      ),
    );
  }
}

class _ModeCard extends StatelessWidget {
  final IconData icon;
  final String label;
  final Color color;
  final bool isSelected;
  final VoidCallback onTap;

  const _ModeCard({
    required this.icon,
    required this.label,
    required this.color,
    required this.isSelected,
    required this.onTap,
  });

  @override
  Widget build(BuildContext context) {
    return InkWell(
      onTap: onTap,
      borderRadius: BorderRadius.circular(12),
      child: Container(
        padding: const EdgeInsets.all(20),
        decoration: BoxDecoration(
          color: isSelected ? color.withOpacity(0.1) : Colors.white,
          border: Border.all(
            color: isSelected ? color : Colors.grey.shade300,
            width: isSelected ? 2 : 1,
          ),
          borderRadius: BorderRadius.circular(12),
        ),
        child: Column(
          children: [
            Icon(icon, size: 40, color: isSelected ? color : Colors.grey),
            const SizedBox(height: 8),
            Text(
              label,
              style: TextStyle(
                fontSize: 16,
                fontWeight: isSelected ? FontWeight.bold : FontWeight.normal,
                color: isSelected ? color : Colors.grey,
              ),
            ),
          ],
        ),
      ),
    );
  }
}

class _SmallModeCard extends StatelessWidget {
  final IconData icon;
  final String label;
  final Color color;
  final bool isSelected;
  final VoidCallback onTap;

  const _SmallModeCard({
    required this.icon,
    required this.label,
    required this.color,
    required this.isSelected,
    required this.onTap,
  });

  @override
  Widget build(BuildContext context) {
    return InkWell(
      onTap: onTap,
      borderRadius: BorderRadius.circular(8),
      child: Container(
        padding: const EdgeInsets.symmetric(vertical: 12, horizontal: 8),
        decoration: BoxDecoration(
          color: isSelected ? color.withOpacity(0.2) : Colors.white,
          border: Border.all(
            color: isSelected ? color : Colors.grey.shade400,
            width: isSelected ? 2 : 1,
          ),
          borderRadius: BorderRadius.circular(8),
        ),
        child: Row(
          mainAxisAlignment: MainAxisAlignment.center,
          children: [
            Icon(icon, size: 20, color: isSelected ? color : Colors.grey[600]),
            const SizedBox(width: 6),
            Text(
              label,
              style: TextStyle(
                fontSize: 13,
                fontWeight: isSelected ? FontWeight.bold : FontWeight.normal,
                color: isSelected ? color : Colors.grey[600],
              ),
            ),
          ],
        ),
      ),
    );
  }
}

class _WeekDayChip extends StatelessWidget {
  final String label;
  final int day;
  final bool isSelected;
  final VoidCallback onTap;

  const _WeekDayChip({
    required this.label,
    required this.day,
    required this.isSelected,
    required this.onTap,
  });

  @override
  Widget build(BuildContext context) {
    return FilterChip(
      label: Text(label),
      selected: isSelected,
      onSelected: (_) => onTap(),
      selectedColor: const Color(0xFF3B82F6),
      labelStyle: TextStyle(
        color: isSelected ? Colors.white : Colors.black,
        fontWeight: isSelected ? FontWeight.bold : FontWeight.normal,
      ),
      showCheckmark: false,
    );
  }
}

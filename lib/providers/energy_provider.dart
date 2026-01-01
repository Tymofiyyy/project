// lib/providers/energy_provider.dart - З ОБРОБКОЮ КОНФЛІКТІВ ТА ЛІМІТІВ
import 'package:flutter/foundation.dart';
import '../models/energy_mode.dart';
import '../models/energy_schedule.dart';
import '../services/api_service.dart';
import 'auth_provider.dart';

class ScheduleConflictException implements Exception {
  final List<Map<String, dynamic>> conflicts;
  final String message;

  ScheduleConflictException(this.conflicts, this.message);

  @override
  String toString() => message;
}

class ScheduleLimitException implements Exception {
  final int currentCount;
  final int maxCount;
  final String message;

  ScheduleLimitException(this.currentCount, this.maxCount, this.message);

  @override
  String toString() => message;
}

class EnergyProvider with ChangeNotifier {
  final ApiService _apiService = ApiService();
  AuthProvider? _authProvider;

  final Map<String, EnergyMode> _energyModes = {};
  final Map<String, List<EnergySchedule>> _schedules = {};
  final Map<String, List<EnergyModeHistory>> _history = {};
  final Map<String, ScheduleLimitInfo> _scheduleLimits = {};

  bool _isLoading = false;
  String? _error;

  Map<String, EnergyMode> get energyModes => _energyModes;
  Map<String, List<EnergySchedule>> get schedules => _schedules;
  Map<String, List<EnergyModeHistory>> get history => _history;
  Map<String, ScheduleLimitInfo> get scheduleLimits => _scheduleLimits;
  bool get isLoading => _isLoading;
  String? get error => _error;

  EnergyMode? getEnergyMode(String deviceId) {
    return _energyModes[deviceId];
  }

  List<EnergySchedule> getSchedules(String deviceId) {
    return _schedules[deviceId] ?? [];
  }

  List<EnergyModeHistory> getHistory(String deviceId) {
    return _history[deviceId] ?? [];
  }

  ScheduleLimitInfo? getScheduleLimit(String deviceId) {
    return _scheduleLimits[deviceId];
  }

  void updateAuth(AuthProvider authProvider) {
    _authProvider = authProvider;
  }

  // ============ ENERGY MODE METHODS ============

  Future<void> loadEnergyMode(String deviceId) async {
    if (_authProvider?.token == null) {
      debugPrint('EnergyProvider: No token available');
      return;
    }

    try {
      debugPrint('EnergyProvider: Loading energy mode for $deviceId');

      final mode = await _apiService.getEnergyMode(
        _authProvider!.token,
        deviceId,
      );

      if (mode != null) {
        _energyModes[deviceId] = mode;
        debugPrint(
            'EnergyProvider: ✅ Loaded mode: ${mode.currentMode} (changed by: ${mode.changedBy})');
        notifyListeners();
      }
    } catch (e) {
      debugPrint('EnergyProvider: ❌ Error loading energy mode: $e');
      _error = 'Помилка завантаження режиму енергії';
      notifyListeners();
    }
  }

  Future<bool> setEnergyMode(String deviceId, String mode) async {
    if (_authProvider?.token == null) {
      debugPrint('EnergyProvider: No token available');
      return false;
    }

    try {
      debugPrint('EnergyProvider: Setting energy mode for $deviceId → $mode');

      _isLoading = true;
      _error = null;
      notifyListeners();

      final oldMode = _energyModes[deviceId];
      _energyModes[deviceId] = EnergyMode(
        deviceId: deviceId,
        currentMode: mode,
        lastChanged: DateTime.now(),
        changedBy: 'manual',
      );
      notifyListeners();

      final success = await _apiService.setEnergyMode(
        _authProvider!.token,
        deviceId,
        mode,
      );

      if (success) {
        debugPrint('EnergyProvider: ✅ Energy mode changed successfully');
        await loadEnergyMode(deviceId);
        return true;
      } else {
        debugPrint('EnergyProvider: ❌ Failed to change energy mode');

        if (oldMode != null) {
          _energyModes[deviceId] = oldMode;
        }

        _error = 'Не вдалося змінити режим';
        notifyListeners();
        return false;
      }
    } catch (e) {
      debugPrint('EnergyProvider: ❌ Error setting energy mode: $e');
      await loadEnergyMode(deviceId);
      _error = 'Помилка зміни режиму';
      notifyListeners();
      return false;
    } finally {
      _isLoading = false;
      notifyListeners();
    }
  }

  Future<void> loadEnergyModeHistory(String deviceId, {int limit = 50}) async {
    if (_authProvider?.token == null) return;

    try {
      debugPrint('EnergyProvider: Loading energy mode history for $deviceId');

      final historyList = await _apiService.getEnergyModeHistory(
        _authProvider!.token,
        deviceId,
        limit: limit,
      );

      _history[deviceId] = historyList;
      debugPrint(
          'EnergyProvider: ✅ Loaded ${historyList.length} history records');
      notifyListeners();
    } catch (e) {
      debugPrint('EnergyProvider: ❌ Error loading history: $e');
    }
  }

  // ============ SCHEDULE LIMIT METHODS ============

  Future<ScheduleLimitInfo?> loadScheduleLimit(String deviceId) async {
    if (_authProvider?.token == null) return null;

    try {
      debugPrint('EnergyProvider: Loading schedule limit for $deviceId');

      final limitInfo = await _apiService.getScheduleLimit(
        _authProvider!.token,
        deviceId,
      );

      if (limitInfo != null) {
        _scheduleLimits[deviceId] = limitInfo;
        debugPrint(
            'EnergyProvider: ✅ Schedule limit: ${limitInfo.current}/${limitInfo.max}');
        notifyListeners();
        return limitInfo;
      }
    } catch (e) {
      debugPrint('EnergyProvider: ❌ Error loading schedule limit: $e');
    }
    return null;
  }

  bool canCreateSchedule(String deviceId) {
    final limit = _scheduleLimits[deviceId];
    if (limit == null) return true; // Якщо ліміт не завантажено, дозволяємо
    return limit.canCreate;
  }

  int getRemainingSchedules(String deviceId) {
    final limit = _scheduleLimits[deviceId];
    if (limit == null) return 3; // Дефолтний максимум
    return limit.remaining;
  }

  // ============ SCHEDULES METHODS ============

  Future<void> loadSchedules(String deviceId) async {
    if (_authProvider?.token == null) return;

    try {
      debugPrint('EnergyProvider: Loading schedules for $deviceId');

      final schedulesList = await _apiService.getEnergySchedules(
        _authProvider!.token,
        deviceId,
      );

      _schedules[deviceId] = schedulesList;
      debugPrint('EnergyProvider: ✅ Loaded ${schedulesList.length} schedules');

      // Також завантажуємо ліміт
      await loadScheduleLimit(deviceId);

      notifyListeners();
    } catch (e) {
      debugPrint('EnergyProvider: ❌ Error loading schedules: $e');
      _error = 'Помилка завантаження розкладів';
      notifyListeners();
    }
  }

  // ПЕРЕВІРКА КОНФЛІКТІВ
  Future<Map<String, dynamic>?> checkScheduleConflicts(
    String deviceId,
    EnergySchedule schedule,
  ) async {
    if (_authProvider?.token == null) return null;

    try {
      debugPrint('EnergyProvider: Checking conflicts for $deviceId');

      final result = await _apiService.checkScheduleConflicts(
        _authProvider!.token,
        deviceId,
        schedule,
      );

      return result;
    } catch (e) {
      debugPrint('EnergyProvider: ❌ Error checking conflicts: $e');
      return null;
    }
  }

  // СТВОРЕННЯ РОЗКЛАДУ З ПЕРЕВІРКОЮ КОНФЛІКТІВ ТА ЛІМІТУ
  Future<bool> createSchedule(
    String deviceId,
    EnergySchedule schedule, {
    bool forceCreate = false,
  }) async {
    if (_authProvider?.token == null) return false;

    try {
      debugPrint('EnergyProvider: Creating schedule for $deviceId');

      _isLoading = true;
      _error = null;
      notifyListeners();

      // Спочатку перевіряємо ліміт
      final limitInfo = await _apiService.getScheduleLimit(
        _authProvider!.token,
        deviceId,
      );

      if (limitInfo != null && !limitInfo.canCreate) {
        debugPrint('EnergyProvider: ❌ Schedule limit reached');
        throw ScheduleLimitException(
          limitInfo.current,
          limitInfo.max,
          'Досягнуто максимум розкладів (${limitInfo.max}) для цього пристрою',
        );
      }

      final result = await _apiService.createEnergySchedule(
        _authProvider!.token,
        deviceId,
        schedule,
        forceCreate: forceCreate,
      );

      if (result != null) {
        // Перевіряємо на помилку ліміту від сервера
        if (result.containsKey('error') &&
            result['error'] == 'Schedule limit reached') {
          debugPrint('EnergyProvider: ❌ Schedule limit reached (server)');
          throw ScheduleLimitException(
            result['currentCount'] ?? 3,
            result['maxCount'] ?? 3,
            result['message'] ?? 'Досягнуто максимум розкладів',
          );
        }

        // Перевіряємо на конфлікти
        if (result.containsKey('conflicts') &&
            result['conflicts'] != null &&
            (result['conflicts'] as List).isNotEmpty &&
            result['success'] != true) {
          final conflicts = result['conflicts'] as List;

          debugPrint(
              'EnergyProvider: ⚠️ Found ${conflicts.length} conflict(s)');

          throw ScheduleConflictException(
            conflicts.cast<Map<String, dynamic>>(),
            result['message'] ?? 'Розклад конфліктує з існуючими',
          );
        }

        // Якщо конфліктів немає або forceCreate = true
        debugPrint('EnergyProvider: ✅ Schedule created successfully');
        await loadSchedules(deviceId);
        return true;
      } else {
        debugPrint('EnergyProvider: ❌ Failed to create schedule');
        _error = 'Не вдалося створити розклад';
        return false;
      }
    } on ScheduleLimitException {
      rethrow;
    } on ScheduleConflictException {
      rethrow;
    } catch (e) {
      debugPrint('EnergyProvider: ❌ Error creating schedule: $e');
      _error = 'Помилка створення розкладу';
      return false;
    } finally {
      _isLoading = false;
      notifyListeners();
    }
  }

  // ОНОВЛЕННЯ РОЗКЛАДУ З ПЕРЕВІРКОЮ КОНФЛІКТІВ
  Future<bool> updateSchedule(
    String deviceId,
    int scheduleId,
    EnergySchedule schedule, {
    bool forceUpdate = false,
  }) async {
    if (_authProvider?.token == null) return false;

    try {
      debugPrint('EnergyProvider: Updating schedule $scheduleId');

      _isLoading = true;
      _error = null;
      notifyListeners();

      final result = await _apiService.updateEnergySchedule(
        _authProvider!.token,
        deviceId,
        scheduleId,
        schedule,
        forceUpdate: forceUpdate,
      );

      if (result != null) {
        // Перевіряємо на конфлікти
        if (result.containsKey('conflicts') &&
            result['conflicts'] != null &&
            (result['conflicts'] as List).isNotEmpty &&
            result['success'] != true) {
          final conflicts = result['conflicts'] as List;

          debugPrint(
              'EnergyProvider: ⚠️ Found ${conflicts.length} conflict(s)');

          throw ScheduleConflictException(
            conflicts.cast<Map<String, dynamic>>(),
            result['message'] ?? 'Оновлення створює конфлікти',
          );
        }

        debugPrint('EnergyProvider: ✅ Schedule updated');
        await loadSchedules(deviceId);
        return true;
      } else {
        debugPrint('EnergyProvider: ❌ Failed to update schedule');
        _error = 'Не вдалося оновити розклад';
        return false;
      }
    } on ScheduleConflictException {
      rethrow;
    } catch (e) {
      debugPrint('EnergyProvider: ❌ Error updating schedule: $e');
      _error = 'Помилка оновлення розкладу';
      return false;
    } finally {
      _isLoading = false;
      notifyListeners();
    }
  }

  Future<bool> deleteSchedule(String deviceId, int scheduleId) async {
    if (_authProvider?.token == null) return false;

    try {
      debugPrint('EnergyProvider: Deleting schedule $scheduleId');

      _isLoading = true;
      _error = null;
      notifyListeners();

      final success = await _apiService.deleteEnergySchedule(
        _authProvider!.token,
        deviceId,
        scheduleId,
      );

      if (success) {
        debugPrint('EnergyProvider: ✅ Schedule deleted');

        if (_schedules.containsKey(deviceId)) {
          _schedules[deviceId]!
              .removeWhere((schedule) => schedule.id == scheduleId);
        }

        // Оновлюємо ліміт після видалення
        await loadScheduleLimit(deviceId);

        notifyListeners();
        return true;
      } else {
        debugPrint('EnergyProvider: ❌ Failed to delete schedule');
        _error = 'Не вдалося видалити розклад';
        return false;
      }
    } catch (e) {
      debugPrint('EnergyProvider: ❌ Error deleting schedule: $e');
      _error = 'Помилка видалення розкладу';
      return false;
    } finally {
      _isLoading = false;
      notifyListeners();
    }
  }

  Future<bool> toggleSchedule(
      String deviceId, int scheduleId, bool isEnabled) async {
    if (_authProvider?.token == null) return false;

    try {
      debugPrint('EnergyProvider: Toggling schedule $scheduleId → $isEnabled');

      final success = await _apiService.toggleEnergySchedule(
        _authProvider!.token,
        deviceId,
        scheduleId,
        isEnabled,
      );

      if (success) {
        debugPrint('EnergyProvider: ✅ Schedule toggled');

        if (_schedules.containsKey(deviceId)) {
          final index = _schedules[deviceId]!
              .indexWhere((schedule) => schedule.id == scheduleId);
          if (index != -1) {
            _schedules[deviceId]![index] =
                _schedules[deviceId]![index].copyWith(isEnabled: isEnabled);
          }
        }

        notifyListeners();
        return true;
      } else {
        debugPrint('EnergyProvider: ❌ Failed to toggle schedule');
        return false;
      }
    } catch (e) {
      debugPrint('EnergyProvider: ❌ Error toggling schedule: $e');
      return false;
    }
  }

  void clearError() {
    _error = null;
    notifyListeners();
  }

  void clearDeviceData(String deviceId) {
    _energyModes.remove(deviceId);
    _schedules.remove(deviceId);
    _history.remove(deviceId);
    _scheduleLimits.remove(deviceId);
    notifyListeners();
  }
}

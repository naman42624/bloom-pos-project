import React, { useState, useCallback, useRef, useEffect } from 'react';
import { View, Text, StyleSheet, ScrollView, TouchableOpacity, RefreshControl, Platform, Modal, TextInput, ActivityIndicator, KeyboardAvoidingView, Switch, Linking } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import * as Location from 'expo-location';
import { Ionicons } from '@expo/vector-icons';
import { useFocusEffect } from '@react-navigation/native';
import { useAuth } from '../context/AuthContext';
import api from '../services/api';
import { Colors, FontSize, Spacing, BorderRadius } from '../constants/theme';
import { formatTime as formatServerTime, parseServerDate, DEFAULT_TZ } from '../utils/datetime';
import { appAlert, showAlert } from '../utils/alert';
import RiderMeterSheet from '../components/attendance/RiderMeterSheet';
import { canAutoClockIn } from '../utils/geofenceRule';
import { readClockInChoice, saveClockInChoice } from '../utils/locationNotice';
import { askClockInLocation } from '../utils/clockInLocation';
import LocationNoticeSheet from '../components/LocationNoticeSheet';
import { meterStepFor, showKmBanner, suggestKind, shopToday } from '../utils/riderKm';

const confirm = (title, msg, onOk) => {
  appAlert(title, msg, [{ text: 'Cancel', style: 'cancel' }, { text: 'OK', onPress: onOk }]);
};

function formatTime(iso) {
  return formatServerTime(iso, 'en-IN', { hour: '2-digit', minute: '2-digit', hour12: true });
}

function formatHours(h) {
  // Handle NaN, null, undefined explicitly
  if (h === null || h === undefined) return '0h 0m';
  if (Number.isNaN(h)) {
    console.warn('⚠️  formatHours received NaN:', h);
    return 'NaN h'; // Show NaN explicitly to diagnose backend issues
  }
  if (h < 0) h = 0; // Prevent negative durations
  const hrs = Math.floor(h);
  const mins = Math.round((h - hrs) * 60);
  return `${hrs}h ${mins}m`;
}

// "Clock me in automatically" switch (phone app only). Uses the same plain-words notice and
// foreground-only location question as the auto clock-in hook.
function AutoClockInRow({ userId }) {
  const [on, setOn] = useState(false);
  const [noticeOpen, setNoticeOpen] = useState(false);
  const [refused, setRefused] = useState(false);

  useEffect(() => {
    let alive = true;
    (async () => {
      const choice = await readClockInChoice(AsyncStorage, userId);
      let granted = false;
      try { granted = (await Location.getForegroundPermissionsAsync())?.status === 'granted'; } catch (e) { /* treat as off */ }
      if (!alive) return;
      setOn(choice === 'yes' && granted);
      setRefused(choice === 'yes' && !granted);
    })();
    return () => { alive = false; };
  }, [userId]);

  const onToggle = async (next) => {
    if (next) { setNoticeOpen(true); return; }
    setOn(false);
    setRefused(false);
    await saveClockInChoice(AsyncStorage, userId, 'no');
  };
  const onContinue = async () => {
    setNoticeOpen(false);
    const result = await askClockInLocation({ Location, storage: AsyncStorage, userId });
    setOn(result === 'granted');
    setRefused(result !== 'granted');
  };
  const onNotNow = async () => {
    setNoticeOpen(false);
    await saveClockInChoice(AsyncStorage, userId, 'no');
  };

  return (
    <View style={styles.autoCard}>
      <View style={styles.autoRow}>
        <Text style={styles.autoLabel}>Clock me in automatically</Text>
        <Switch value={on} onValueChange={onToggle} trackColor={{ true: Colors.primary }} accessibilityLabel="Clock me in automatically" />
      </View>
      {refused && (
        <View style={{ marginTop: Spacing.sm }}>
          <Text style={styles.autoHelp}>Location is off for Flower point. Turn it on in your phone's Settings.</Text>
          <TouchableOpacity style={styles.autoBtn} onPress={() => Linking.openSettings()} accessibilityRole="button">
            <Text style={styles.autoBtnText}>Open Settings</Text>
          </TouchableOpacity>
        </View>
      )}
      <LocationNoticeSheet visible={noticeOpen} kind="clockIn" onContinue={onContinue} onNotNow={onNotNow} />
    </View>
  );
}

export default function AttendanceScreen({ navigation, route }) {
  const { user, activeLocation, locations: assignedLocations, settings } = useAuth();
  // Opened from the Off shift card (RootNavigator's shift overlay): clocking
  // in is refused off shift (Start shift is the way in), and My Advances is
  // not reachable off shift (server/utils/shift-routes.js), so both are hidden.
  const offShiftView = route?.name === 'ShiftAttendance';
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [attendance, setAttendance] = useState(null);
  const [todayLogs, setTodayLogs] = useState([]);
  const [totalHoursToday, setTotalHoursToday] = useState(0);
  const [activeOutdoor, setActiveOutdoor] = useState(null);
  const [locations, setLocations] = useState([]);
  const [selectedLocation, setSelectedLocation] = useState(null);
  const [outdoorModal, setOutdoorModal] = useState(false);
  const [outdoorReason, setOutdoorReason] = useState('');
  const [actionLoading, setActionLoading] = useState(false);
  const [history, setHistory] = useState([]);
  const [outdoorRequests, setOutdoorRequests] = useState([]);
  const [lateMinutesToday, setLateMinutesToday] = useState(0);
  const [overtimeMinutesToday, setOvertimeMinutesToday] = useState(0);
  const [missedClockInSent, setMissedClockInSent] = useState(false);
  const [myShiftStart, setMyShiftStart] = useState(null);
  // Rider bike meter readings (rider km place). kmStatus null = no gating.
  const [kmStatus, setKmStatus] = useState(null);
  // { kind, then: 'clock_in' | 'clock_out' | null, choose, locationId }
  const [meterSheet, setMeterSheet] = useState(null);

  const role = user?.role;
  const isOwner = role === 'owner';
  const isStaff = role === 'owner' || role === 'manager' || role === 'employee' || role === 'counter_staff' || role === 'florist_staff' || role === 'delivery_partner';
  const isManagerOrOwner = role === 'owner' || role === 'manager';
  const isRider = role === 'delivery_partner';
  
  const managerOverrideOn = settings?.pref_manager_override?.value === '1';
  // Owners don't clock in/out. If manager override is ON, regular staff cannot clock in/out either.
  const canClockInOut = isStaff && !isOwner && !(managerOverrideOn && role !== 'manager');

  const fetchData = useCallback(async () => {
    try {
      const [todayRes, locsRes, histRes, outdoorRes, kmRes] = await Promise.all([
        api.getTodayAttendance(),
        api.getLocations(),
        api.getAttendanceHistory({ limit: 7 }),
        isManagerOrOwner ? api.getOutdoorDutyRequests({ status: 'requested' }) : Promise.resolve({ data: [] }),
        // A failed status leaves kmStatus null: no meter step, the server still decides.
        isRider ? api.getMyKmStatus().catch(() => null) : Promise.resolve(null),
      ]);
      setKmStatus(kmRes?.data || null);
      setAttendance(todayRes.data?.attendance || null);
      setTodayLogs(todayRes.data?.logs || []);
      setTotalHoursToday(todayRes.data?.totalEffectiveToday || 0);
      setActiveOutdoor(todayRes.data?.activeOutdoor || null);
      setLateMinutesToday(todayRes.data?.lateMinutesToday || 0);
      setOvertimeMinutesToday(todayRes.data?.overtimeMinutesToday || 0);
      if (!isManagerOrOwner) {
        api.getShifts().then((res) => setMyShiftStart((res.data || [])[0]?.shift_start || null)).catch(() => {});
      }
      const allLocations = locsRes.data?.locations || locsRes.data || [];
      const allowedIds = new Set((assignedLocations || []).map((l) => l.id));
      const locs = allLocations
        .filter(l => (l.type === 'shop' || l.type == null) && l.is_active !== 0)
        .filter(l => isOwner || allowedIds.size === 0 || allowedIds.has(l.id));
      setLocations(locs);
      if (!selectedLocation && locs.length > 0) {
        const primary = activeLocation && locs.some((l) => l.id === activeLocation.id)
          ? activeLocation
          : locs[0];
        setSelectedLocation(primary);
      }
      setHistory(histRes.data?.attendance || []);
      setOutdoorRequests(outdoorRes.data || []);
    } catch (e) {
      console.error('Fetch attendance error:', e);
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, [selectedLocation, activeLocation, isManagerOrOwner, isRider]);

  useFocusEffect(useCallback(() => { fetchData(); }, [fetchData]));

  const clockInLocationId = () => selectedLocation?.id || activeLocation?.id || locations[0]?.id;
  // The shop the rider's meter reading belongs to: today's open log first.
  const meterLocationId = () => (isClockedIn && attendance?.location_id) || clockInLocationId();

  const openMeterSheet = (kind, then, extra = {}) => {
    setMeterSheet({ kind, then, choose: false, locationId: then === 'clock_in' ? clockInLocationId() : meterLocationId(), ...extra });
  };

  // A clock 409 KM_* means our status was stale: reload it and show the
  // matching step (the sheet, or the "missing" message).
  const handleKmBlock = async (e, action) => {
    let st = null;
    try { st = (await api.getMyKmStatus())?.data || null; } catch (_) { st = null; }
    if (st) setKmStatus(st);
    let step = st ? meterStepFor(st, action) : null;
    if (!step) {
      if (e.code === 'KM_LEAVE_NEEDED') step = { kind: 'leave' };
      else if (action === 'clock_in') step = { kind: 'arrive' };
      else step = { blocked: e.raw_message || e.message };
    }
    if (step.kind) openMeterSheet(step.kind, action);
    else showAlert('Bike meter reading missing', step.blocked);
  };
  const isKmBlock = (e) => e && (e.code === 'KM_ARRIVE_NEEDED' || e.code === 'KM_LEAVE_NEEDED');
  // After any other clock failure (e.g. a dropped request) reload the meter
  // status, so a retry does not ask for the photo again. A failed reload
  // keeps the local status set when the reading was saved.
  const refreshKmStatus = async () => {
    if (!isRider) return;
    try {
      const st = (await api.getMyKmStatus())?.data;
      if (st) setKmStatus(st);
    } catch (_) { /* keep what we have */ }
  };

  const doClockIn = async (locationId) => {
    setActionLoading(true);
    try {
      await api.clockIn({ location_id: locationId, method: 'manual' });
      await fetchData();
    } catch (e) {
      if (isKmBlock(e)) await handleKmBlock(e, 'clock_in');
      else {
        appAlert('Error', e.message || 'Failed to clock in.');
        await refreshKmStatus();
      }
    } finally {
      setActionLoading(false);
    }
  };

  const doClockOut = async () => {
    setActionLoading(true);
    try {
      await api.clockOut({ method: 'manual' });
      await fetchData();
    } catch (e) {
      if (isKmBlock(e)) await handleKmBlock(e, 'clock_out');
      else {
        appAlert('Error', e.message || 'Failed to clock out.');
        await refreshKmStatus();
      }
    } finally {
      setActionLoading(false);
    }
  };

  const handleClockIn = async () => {
    const locationId = clockInLocationId();
    if (!locationId) {
      appAlert('Select Location', 'Please select a location to clock in.');
      return;
    }
    const step = isRider ? meterStepFor(kmStatus, 'clock_in') : null;
    if (step?.kind) { openMeterSheet(step.kind, 'clock_in'); return; }
    await doClockIn(locationId);
  };

  const handleClockOut = async () => {
    const step = isRider ? meterStepFor(kmStatus, 'clock_out') : null;
    if (step?.blocked) { showAlert('Bike meter reading missing', step.blocked); return; }
    // Saving the Going home reading is the confirmation: no extra "Are you sure".
    if (step?.kind) { openMeterSheet(step.kind, 'clock_out'); return; }
    confirm('Clock Out', 'Are you sure you want to clock out?', doClockOut);
  };

  const openAddReading = () => {
    openMeterSheet(suggestKind(kmStatus?.last_reading, shopToday()), null, { choose: true });
  };

  const handleMeterSaved = async (reading, savedKind) => {
    const sheet = meterSheet;
    setMeterSheet(null);
    // The reading is saved: mark it here first, so if the clock call below
    // fails, the next Clock In / Clock Out tap goes straight through.
    const kind = savedKind || sheet?.kind;
    setKmStatus((st) => (st ? {
      ...st,
      ...(kind === 'arrive' ? { has_arrive: true, has_leave: false } : {}),
      ...(kind === 'leave' ? { has_leave: true } : {}),
      last_reading: reading || st.last_reading,
    } : st));
    if (sheet?.then === 'clock_in') await doClockIn(sheet.locationId);
    else if (sheet?.then === 'clock_out') await doClockOut();
    else await fetchData();
  };

  const handleUndoAutoClockIn = async () => {
    if (!attendance?.id) return;
    confirm('Undo Clock-In', "This will remove today's automatic clock-in. Continue?", async () => {
      setActionLoading(true);
      try {
        await api.undoAutoClockIn(attendance.id);
        await fetchData();
      } catch (e) {
        appAlert('Error', e.message || 'Failed to undo.');
      } finally {
        setActionLoading(false);
      }
    });
  };

  const handleMissedClockIn = async () => {
    const locationId = selectedLocation?.id || activeLocation?.id || locations[0]?.id;
    if (!locationId) return;
    setActionLoading(true);
    try {
      const res = await api.reportMissedClockIn({ location_id: locationId });
      setMissedClockInSent(true);
      if (res.data?.already_sent) {
        // Server-side dedup already covered this today — still show the
        // "sent" state locally so the link disappears either way.
      }
    } catch (e) {
      appAlert('Error', e.message || 'Could not send that — try again.');
    } finally {
      setActionLoading(false);
    }
  };

  // Gates the missed-clock-in shortcut on actually being past this
  // person's own shift start — defaults open (shows the shortcut) when no
  // shift is configured, rather than silently hiding a real feature.
  const isPastMyShiftStart = () => {
    if (!myShiftStart) return true;
    const nowStr = currentTime.toLocaleTimeString('en-GB', { timeZone: DEFAULT_TZ, hour: '2-digit', minute: '2-digit', hour12: false });
    return nowStr >= myShiftStart.slice(0, 5);
  };

  const handleOutdoorRequest = async () => {
    if (!outdoorReason.trim()) {
      appAlert('Error', 'Please enter a reason.');
      return;
    }
    setActionLoading(true);
    try {
      await api.requestOutdoorDuty({ reason: outdoorReason.trim(), location_id: selectedLocation?.id });
      setOutdoorModal(false);
      setOutdoorReason('');
      await fetchData();
    } catch (e) {
      appAlert('Error', e.message || 'Failed to request outdoor duty.');
    } finally {
      setActionLoading(false);
    }
  };

  const handleCompleteOutdoor = async () => {
    if (!activeOutdoor) return;
    setActionLoading(true);
    try {
      await api.completeOutdoorDuty(activeOutdoor.id);
      await fetchData();
    } catch (e) {
      appAlert('Error', e.message || 'Failed to complete outdoor duty.');
    } finally {
      setActionLoading(false);
    }
  };

  const handleApproveOutdoor = async (id) => {
    setActionLoading(true);
    try {
      await api.approveOutdoorDuty(id);
      await fetchData();
    } catch (e) {
      appAlert('Error', e.message || 'Failed to approve.');
    } finally {
      setActionLoading(false);
    }
  };

  const handleRejectOutdoor = async (id) => {
    setActionLoading(true);
    try {
      await api.rejectOutdoorDuty(id);
      await fetchData();
    } catch (e) {
      appAlert('Error', e.message || 'Failed to reject.');
    } finally {
      setActionLoading(false);
    }
  };

  const isClockedIn = attendance && attendance.clock_in && !attendance.clock_out;
  const isClockedOut = attendance && attendance.clock_out;

  // Live elapsed time when clocked in
  const [elapsedTime, setElapsedTime] = useState(null);
  const [currentTime, setCurrentTime] = useState(new Date()); // Live device time

  useEffect(() => {
    const timer = setInterval(() => setCurrentTime(new Date()), 1000);
    return () => clearInterval(timer);
  }, []);

  useEffect(() => {
    if (!isClockedIn || !attendance?.clock_in) {
      setElapsedTime(null);
      return;
    }
    const update = () => {
      // Sum up hours from all completed logs today
      const completedHours = todayLogs
        .filter(l => l.clock_out && l.id !== attendance.id)
        .reduce((sum, l) => sum + (l.total_hours || 0), 0);
      const inTime = parseServerDate(attendance.clock_in);
      const currentShift = inTime
        ? Math.max(0, (Date.now() - inTime.getTime()) / (1000 * 60 * 60))
        : 0;
      setElapsedTime(completedHours + currentShift);
    };
    update();
    const interval = setInterval(update, 30000); // update every 30s
    return () => clearInterval(interval);
  }, [isClockedIn, attendance?.clock_in, todayLogs]);

  if (loading) {
    return (
      <View style={styles.center}>
        <ActivityIndicator size="large" color={Colors.primary} />
      </View>
    );
  }

  return (
    <ScrollView
      style={styles.container}
      contentContainerStyle={styles.content}
      refreshControl={<RefreshControl refreshing={refreshing} onRefresh={() => { setRefreshing(true); fetchData(); }} colors={[Colors.primary]} />}
    >
      {Platform.OS !== 'web' && canAutoClockIn(role) && user?.id ? <AutoClockInRow userId={user.id} /> : null}

      {/* ─── Manager Override Banner ──────────────────────── */}
      {managerOverrideOn && role !== 'manager' && role !== 'owner' && (
        <View style={[styles.statusCard, { alignItems: 'center', backgroundColor: '#FFF3E0' }]}>
          <Ionicons name="shield-checkmark" size={40} color={Colors.warning} />
          <Text style={[styles.statusTitle, { marginTop: 8 }]}>Manager Override Active</Text>
          <Text style={[styles.statusSubtitle, { textAlign: 'center' }]}>Your attendance is currently being managed by the store manager. You do not need to clock in/out manually.</Text>
        </View>
      )}

      {/* ─── Rider: clocked in (even automatically) without Arriving ─── */}
      {isRider && showKmBanner(kmStatus) && (
        <View style={styles.kmBanner}>
          <View style={styles.kmBannerHead}>
            <Ionicons name="speedometer-outline" size={26} color={Colors.warning} />
            <Text style={styles.kmBannerText}>Add your bike meter reading</Text>
          </View>
          <TouchableOpacity
            style={styles.kmBannerBtn}
            onPress={() => openMeterSheet('arrive', null)}
            accessibilityRole="button"
          >
            <Ionicons name="camera" size={22} color={Colors.textOnPrimary} />
            <Text style={styles.kmBannerBtnText}>Add km reading</Text>
          </TouchableOpacity>
        </View>
      )}

      {/* ─── Today's Status Card ──────────────────────────── */}
      {canClockInOut && (
      <View style={styles.statusCard}>
        <View style={styles.statusHeader}>
          <Ionicons
            name={isClockedIn ? 'checkmark-circle' : isClockedOut ? 'checkmark-done-circle' : 'time-outline'}
            size={40}
            color={isClockedIn ? Colors.secondary : isClockedOut ? Colors.textLight : Colors.warning}
          />
          <View style={styles.statusHeaderText}>
            <Text style={styles.statusTitle}>
              {isClockedIn ? 'On Duty' : isClockedOut ? 'Shift Complete' : 'Not Clocked In'}
            </Text>
            {attendance?.location_name && (
              <Text style={styles.statusSubtitle}>{attendance.location_name}</Text>
            )}
          </View>
        </View>

        {/* Live Device Time */}
        <View style={styles.liveTimeContainer}>
          <Text style={styles.liveTimeText}>
            {currentTime.toLocaleTimeString([], { timeZone: DEFAULT_TZ, hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: true })}
          </Text>
          <Text style={styles.liveDateText}>
            {currentTime.toLocaleDateString([], { timeZone: DEFAULT_TZ, weekday: 'long', year: 'numeric', month: 'short', day: 'numeric' })}
          </Text>
        </View>

        {attendance && (
          <View style={styles.timeRow}>
            <View style={styles.timeBlock}>
              <Text style={styles.timeLabel}>Clock In</Text>
              <Text style={[styles.timeValue, { color: Colors.secondary }]}>{formatTime(attendance.clock_in)}</Text>
              {attendance.late_arrival === 1 && <Text style={styles.lateTag}>LATE</Text>}
            </View>
            <View style={styles.timeDivider} />
            <View style={styles.timeBlock}>
              <Text style={styles.timeLabel}>Clock Out</Text>
              <Text style={[styles.timeValue, { color: attendance.clock_out ? Colors.danger : Colors.textLight }]}>
                {formatTime(attendance.clock_out)}
              </Text>
              {attendance.early_departure === 1 && <Text style={styles.earlyTag}>EARLY</Text>}
            </View>
            <View style={styles.timeDivider} />
            <View style={styles.timeBlock}>
              <Text style={styles.timeLabel}>Hours</Text>
              <Text style={styles.timeValue}>
                {isClockedIn ? formatHours(elapsedTime || 0) : formatHours(attendance.effective_hours || 0)}
              </Text>
              {isClockedIn && <Text style={[styles.lateTag, { backgroundColor: '#E8F5E9', color: Colors.success || '#4CAF50' }]}>LIVE</Text>}
            </View>
          </View>
        )}

        {isClockedIn && attendance?.clock_in_method === 'auto_geofence' && (
          <View style={styles.autoClockInBanner}>
            <Ionicons name="information-circle-outline" size={18} color={Colors.primary} />
            <Text style={styles.autoClockInText}>
              Clocked in automatically at {attendance.location_name || 'this location'}, {formatTime(attendance.clock_in)}.
            </Text>
            <TouchableOpacity onPress={handleUndoAutoClockIn} disabled={actionLoading}>
              <Text style={styles.undoLink}>Wasn't at work? Undo clock-in</Text>
            </TouchableOpacity>
          </View>
        )}

        {(lateMinutesToday > 0 || overtimeMinutesToday > 0) && (
          <View style={styles.ownStatusLine}>
            {lateMinutesToday > 0 && (
              <Text style={styles.ownStatusText}>You clocked in {lateMinutesToday} min after your shift started today</Text>
            )}
            {overtimeMinutesToday > 0 && (
              <Text style={styles.ownStatusText}>You've worked {overtimeMinutesToday} min past your shift end today</Text>
            )}
          </View>
        )}

        {/* Location Selector — shown when not actively clocked in */}
        {!isClockedIn && locations.length > 0 && (
          <View style={styles.locRow}>
            <Text style={styles.locLabel}>Select Location:</Text>
            <ScrollView horizontal showsHorizontalScrollIndicator={false} style={styles.locChips}>
              {locations.map(loc => (
                <TouchableOpacity
                  key={loc.id}
                  style={[styles.locChip, selectedLocation?.id === loc.id && styles.locChipActive]}
                  onPress={() => setSelectedLocation(loc)}
                >
                  <Text style={[styles.locChipText, selectedLocation?.id === loc.id && styles.locChipTextActive]}>
                    {loc.name}
                  </Text>
                </TouchableOpacity>
              ))}
            </ScrollView>
          </View>
        )}

        {/* Clock In / Clock Out Buttons */}
        <View style={styles.actionRow}>
          {offShiftView && !isClockedIn && (
            <Text style={styles.offShiftNote}>To clock in, go back and tap Start shift.</Text>
          )}

          {!offShiftView && !isClockedIn && !isClockedOut && (
            <TouchableOpacity
              style={[styles.clockBtn, { backgroundColor: Colors.secondary }]}
              onPress={handleClockIn}
              disabled={actionLoading}
            >
              <Ionicons name="log-in-outline" size={22} color="#fff" />
              <Text style={styles.clockBtnText}>Clock In</Text>
            </TouchableOpacity>
          )}

          {isClockedIn && (
            <>
              <TouchableOpacity
                style={[styles.clockBtn, { backgroundColor: Colors.danger }]}
                onPress={handleClockOut}
                disabled={actionLoading}
              >
                <Ionicons name="log-out-outline" size={22} color="#fff" />
                <Text style={styles.clockBtnText}>Clock Out</Text>
              </TouchableOpacity>

              {!offShiftView && !activeOutdoor && (
                <TouchableOpacity
                  style={[styles.clockBtn, { backgroundColor: Colors.warning, marginLeft: Spacing.sm }]}
                  onPress={() => setOutdoorModal(true)}
                  disabled={actionLoading}
                >
                  <Ionicons name="walk-outline" size={22} color="#fff" />
                  <Text style={styles.clockBtnText}>Outdoor Duty</Text>
                </TouchableOpacity>
              )}

              {!offShiftView && activeOutdoor && activeOutdoor.status === 'approved' && (
                <TouchableOpacity
                  style={[styles.clockBtn, { backgroundColor: Colors.info || '#2196F3', marginLeft: Spacing.sm }]}
                  onPress={handleCompleteOutdoor}
                  disabled={actionLoading}
                >
                  <Ionicons name="return-down-back-outline" size={22} color="#fff" />
                  <Text style={styles.clockBtnText}>Return</Text>
                </TouchableOpacity>
              )}
            </>
          )}

          {!offShiftView && isClockedOut && (
            <TouchableOpacity
              style={[styles.clockBtn, { backgroundColor: Colors.secondary }]}
              onPress={handleClockIn}
              disabled={actionLoading}
            >
              <Ionicons name="log-in-outline" size={22} color="#fff" />
              <Text style={styles.clockBtnText}>Clock In Again</Text>
            </TouchableOpacity>
          )}
        </View>

        {isRider && (
          <TouchableOpacity
            style={styles.addKmLink}
            onPress={openAddReading}
            disabled={actionLoading}
            accessibilityRole="button"
          >
            <Ionicons name="speedometer-outline" size={20} color={Colors.primary} />
            <Text style={styles.addKmLinkText}>Add km reading</Text>
          </TouchableOpacity>
        )}

        {!isClockedIn && !isClockedOut && !missedClockInSent && isPastMyShiftStart() && (
          <TouchableOpacity style={styles.missedClockInLink} onPress={handleMissedClockIn} disabled={actionLoading}>
            <Ionicons name="alert-circle-outline" size={14} color={Colors.textLight} />
            <Text style={styles.missedClockInText}>Didn't get a chance to clock in? Let your manager know</Text>
          </TouchableOpacity>
        )}
        {missedClockInSent && (
          <Text style={styles.missedClockInSentText}>Your manager has been notified.</Text>
        )}

        {activeOutdoor && (
          <View style={[styles.outdoorBanner, { backgroundColor: activeOutdoor.status === 'approved' ? '#E8F5E9' : '#FFF3E0' }]}>
            <Ionicons name="walk" size={20} color={activeOutdoor.status === 'approved' ? Colors.secondary : Colors.warning} />
            <View style={{ flex: 1, marginLeft: Spacing.sm }}>
              <Text style={styles.outdoorBannerTitle}>
                Outdoor Duty: {activeOutdoor.status === 'approved' ? 'Active' : 'Pending Approval'}
              </Text>
              <Text style={styles.outdoorBannerReason}>{activeOutdoor.reason}</Text>
            </View>
          </View>
        )}

        {/* Today's Log Timeline */}
        {todayLogs.length > 0 && (
          <View style={styles.todayLogSection}>
            <Text style={styles.todayLogTitle}>Today's Log</Text>
            <Text style={styles.todayLogTotal}>Total: {formatHours(totalHoursToday)}</Text>
            {todayLogs.map((log, idx) => (
              <View key={log.id} style={styles.logEntry}>
                <View style={styles.logTimeline}>
                  <View style={[styles.logDot, { backgroundColor: log.clock_out ? Colors.secondary : Colors.warning }]} />
                  {idx < todayLogs.length - 1 && <View style={styles.logLine} />}
                </View>
                <View style={styles.logContent}>
                  <View style={styles.logTimeRow}>
                    <Text style={styles.logTimeIn}>{formatTime(log.clock_in)}</Text>
                    <Ionicons name="arrow-forward" size={14} color={Colors.textLight} />
                    <Text style={[styles.logTimeOut, !log.clock_out && { color: Colors.warning }]}>
                      {log.clock_out ? formatTime(log.clock_out) : 'Active'}
                    </Text>
                    <Text style={styles.logHours}>
                      {log.clock_out ? formatHours(log.total_hours) : '...'}
                    </Text>
                  </View>
                  <View style={styles.logFlags}>
                    {log.late_arrival === 1 && <Text style={styles.lateTag}>LATE</Text>}
                    {log.early_departure === 1 && <Text style={styles.earlyTag}>EARLY</Text>}
                    {log.location_name && <Text style={styles.logLocation}>{log.location_name}</Text>}
                  </View>
                </View>
              </View>
            ))}
          </View>
        )}
      </View>
      )}

      {/* ─── Owner Welcome Card ─────────────────────────── */}
      {isOwner && (
        <View style={styles.statusCard}>
          <View style={styles.statusHeader}>
            <Ionicons name="shield-checkmark" size={40} color={Colors.primary} />
            <View style={styles.statusHeaderText}>
              <Text style={styles.statusTitle}>Staff Management</Text>
              <Text style={styles.statusSubtitle}>View attendance, manage shifts & salaries</Text>
            </View>
          </View>
        </View>
      )}

      {/* ─── Manager: Pending Outdoor Requests ──────────── */}
      {isManagerOrOwner && outdoorRequests.length > 0 && (
        <View style={styles.section}>
          <Text style={styles.sectionTitle}>Pending Outdoor Requests</Text>
          {outdoorRequests.map(req => (
            <View key={req.id} style={styles.requestCard}>
              <View style={{ flex: 1 }}>
                <Text style={styles.requestName}>{req.user_name}</Text>
                <Text style={styles.requestReason}>{req.reason}</Text>
                <Text style={styles.requestTime}>{formatTime(req.start_time)} • {req.location_name}</Text>
              </View>
              <View style={styles.requestActions}>
                <TouchableOpacity
                  style={[styles.reqBtn, { backgroundColor: Colors.secondary }]}
                  onPress={() => handleApproveOutdoor(req.id)}
                  disabled={actionLoading}
                >
                  <Ionicons name="checkmark" size={18} color="#fff" />
                </TouchableOpacity>
                <TouchableOpacity
                  style={[styles.reqBtn, { backgroundColor: Colors.danger, marginLeft: 6 }]}
                  onPress={() => handleRejectOutdoor(req.id)}
                  disabled={actionLoading}
                >
                  <Ionicons name="close" size={18} color="#fff" />
                </TouchableOpacity>
              </View>
            </View>
          ))}
        </View>
      )}

      {/* ─── Quick Links (Manager/Owner) ─────────────────── */}
      {isManagerOrOwner && (
        <View style={styles.quickLinks}>
          <TouchableOpacity style={styles.quickLink} onPress={() => navigation.navigate('StaffAttendance')}>
            <Ionicons name="people" size={20} color={Colors.primary} />
            <Text style={styles.quickLinkText}>Staff Today</Text>
          </TouchableOpacity>
          <TouchableOpacity style={styles.quickLink} onPress={() => navigation.navigate('AttendanceReport')}>
            <Ionicons name="bar-chart" size={20} color={Colors.primary} />
            <Text style={styles.quickLinkText}>Reports</Text>
          </TouchableOpacity>
          <TouchableOpacity style={styles.quickLink} onPress={() => navigation.navigate('SalaryAdvances')}>
            <Ionicons name="cash" size={20} color={Colors.primary} />
            <Text style={styles.quickLinkText}>Advances</Text>
          </TouchableOpacity>
          <TouchableOpacity style={styles.quickLink} onPress={() => navigation.navigate('ShiftManagement')}>
            <Ionicons name="calendar" size={20} color={Colors.primary} />
            <Text style={styles.quickLinkText}>Shifts</Text>
          </TouchableOpacity>
          {isOwner && (
            <TouchableOpacity style={styles.quickLink} onPress={() => navigation.navigate('SalaryManagement')}>
              <Ionicons name="wallet" size={20} color={Colors.primary} />
              <Text style={styles.quickLinkText}>Salaries</Text>
            </TouchableOpacity>
          )}
          {(isOwner || role === 'manager') && (
            <TouchableOpacity style={styles.quickLink} onPress={() => navigation.navigate('LiveDeliveryMap')}>
              <Ionicons name="map" size={20} color={Colors.primary} />
              <Text style={styles.quickLinkText}>Live Map</Text>
            </TouchableOpacity>
          )}
        </View>
      )}

      {!isManagerOrOwner && !offShiftView && (
        <View style={styles.quickLinks}>
          <TouchableOpacity style={styles.quickLink} onPress={() => navigation.navigate('SalaryAdvances')}>
            <Ionicons name="cash" size={20} color={Colors.primary} />
            <Text style={styles.quickLinkText}>My Advances</Text>
          </TouchableOpacity>
        </View>
      )}

      {/* ─── Recent History ──────────────────────────────── */}
      {canClockInOut && (
      <View style={styles.section}>
        <Text style={styles.sectionTitle}>Recent Attendance</Text>
        {history.length === 0 ? (
          <Text style={styles.emptyText}>No attendance records yet.</Text>
        ) : (
          history.map(h => (
            <View key={h.id} style={styles.historyRow}>
              <View style={styles.historyDate}>
                <Text style={styles.historyDay}>{new Date(h.date).toLocaleDateString([], { timeZone: DEFAULT_TZ, weekday: 'short' })}</Text>
                <Text style={styles.historyDateText}>{new Date(h.date).toLocaleDateString([], { timeZone: DEFAULT_TZ, day: 'numeric', month: 'short' })}</Text>
              </View>
              <View style={styles.historyInfo}>
                <Text style={styles.historyTime}>
                  {formatTime(h.clock_in)} — {formatTime(h.clock_out)}
                </Text>
                <View style={styles.historyFlags}>
                  {h.late_arrival === 1 && <Text style={styles.lateTag}>LATE</Text>}
                  {h.early_departure === 1 && <Text style={styles.earlyTag}>EARLY</Text>}
                </View>
              </View>
              <Text style={styles.historyHours}>{formatHours(h.effective_hours)}</Text>
            </View>
          ))
        )}
      </View>
      )}

      {isRider && (
        <RiderMeterSheet
          visible={!!meterSheet}
          kind={meterSheet?.kind || 'arrive'}
          locationId={meterSheet?.locationId}
          allowKindChoice={!!meterSheet?.choose}
          lastReading={kmStatus?.last_reading || null}
          onSaved={handleMeterSaved}
          onClose={() => setMeterSheet(null)}
        />
      )}

      {/* ─── Outdoor Duty Modal ──────────────────────────── */}
      <Modal visible={outdoorModal} transparent animationType="fade" onRequestClose={() => setOutdoorModal(false)}>
        <KeyboardAvoidingView style={styles.modalOverlay} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
          <View style={styles.modalContent}>
            <Text style={styles.modalTitle}>Request Outdoor Duty</Text>
            <TextInput
              style={styles.modalInput}
              placeholder="Reason (e.g., Bank visit, Supplier pickup)"
              placeholderTextColor={Colors.textLight}
              value={outdoorReason}
              onChangeText={setOutdoorReason}
              multiline
            />
            <View style={styles.modalActions}>
              <TouchableOpacity style={styles.modalCancel} onPress={() => { setOutdoorModal(false); setOutdoorReason(''); }}>
                <Text style={styles.modalCancelText}>Cancel</Text>
              </TouchableOpacity>
              <TouchableOpacity
                style={[styles.modalSubmit, !outdoorReason.trim() && { opacity: 0.5 }]}
                onPress={handleOutdoorRequest}
                disabled={!outdoorReason.trim() || actionLoading}
              >
                <Text style={styles.modalSubmitText}>{actionLoading ? 'Sending...' : 'Request'}</Text>
              </TouchableOpacity>
            </View>
          </View>
        </KeyboardAvoidingView>
      </Modal>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: Colors.background },
  content: { padding: Spacing.md, paddingBottom: 40 },
  center: { flex: 1, justifyContent: 'center', alignItems: 'center' },

  autoCard: { backgroundColor: Colors.surface, borderRadius: BorderRadius.lg, padding: Spacing.md, marginBottom: Spacing.md, borderWidth: 1, borderColor: Colors.border },
  autoRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', minHeight: 48 },
  autoLabel: { flex: 1, fontSize: FontSize.md, fontWeight: '600', color: Colors.text, marginRight: Spacing.sm },
  autoHelp: { fontSize: FontSize.sm, color: Colors.text },
  autoBtn: { minHeight: 48, alignItems: 'center', justifyContent: 'center', marginTop: Spacing.sm, borderRadius: BorderRadius.md, borderWidth: 1, borderColor: Colors.primary },
  autoBtnText: { color: Colors.primary, fontSize: FontSize.md, fontWeight: '700' },

  statusCard: {
    backgroundColor: Colors.surface, borderRadius: BorderRadius.lg,
    padding: Spacing.lg, marginBottom: Spacing.md,
    shadowColor: '#000', shadowOpacity: 0.06, shadowRadius: 8, elevation: 3,
  },
  statusHeader: { flexDirection: 'row', alignItems: 'center', marginBottom: Spacing.md },
  statusHeaderText: { marginLeft: Spacing.md },
  statusTitle: { fontSize: FontSize.xl, fontWeight: '700', color: Colors.text },
  statusSubtitle: { fontSize: FontSize.sm, color: Colors.textLight, marginTop: 2 },

  timeRow: { flexDirection: 'row', marginBottom: Spacing.md },
  timeBlock: { flex: 1, alignItems: 'center' },
  timeDivider: { width: 1, backgroundColor: Colors.border, marginHorizontal: Spacing.xs },
  timeLabel: { fontSize: FontSize.xs, color: Colors.textLight, marginBottom: 4 },
  timeValue: { fontSize: FontSize.lg, fontWeight: '700', color: Colors.text },

  lateTag: {
    fontSize: 10, fontWeight: '700', color: '#fff', backgroundColor: Colors.danger,
    paddingHorizontal: 6, paddingVertical: 2, borderRadius: 4, marginTop: 4, overflow: 'hidden',
  },
  earlyTag: {
    fontSize: 10, fontWeight: '700', color: '#fff', backgroundColor: Colors.warning,
    paddingHorizontal: 6, paddingVertical: 2, borderRadius: 4, marginTop: 4, overflow: 'hidden',
  },

  locRow: { marginBottom: Spacing.md },
  locLabel: { fontSize: FontSize.sm, color: Colors.textLight, marginBottom: Spacing.xs },
  locChips: { flexDirection: 'row' },
  locChip: {
    paddingHorizontal: 16, paddingVertical: 10, borderRadius: 20,
    backgroundColor: Colors.background, marginRight: Spacing.xs, borderWidth: 1, borderColor: Colors.border,
  },
  locChipActive: { backgroundColor: Colors.primary, borderColor: Colors.primary },
  locChipText: { fontSize: FontSize.sm, color: Colors.text, fontWeight: '500' },
  locChipTextActive: { color: '#fff' },

  actionRow: { flexDirection: 'row', marginBottom: Spacing.sm },
  clockBtn: {
    flex: 1, flexDirection: 'row', alignItems: 'center', justifyContent: 'center',
    paddingVertical: 14, borderRadius: BorderRadius.md, gap: 8,
  },
  clockBtnText: { color: '#fff', fontSize: FontSize.md, fontWeight: '700' },
  offShiftNote: { flex: 1, fontSize: FontSize.md, color: Colors.textSecondary, textAlign: 'center', paddingVertical: Spacing.md },

  outdoorBanner: {
    flexDirection: 'row', alignItems: 'center', padding: Spacing.sm,
    borderRadius: BorderRadius.md, marginTop: Spacing.xs,
  },
  outdoorBannerTitle: { fontSize: FontSize.sm, fontWeight: '600', color: Colors.text },
  outdoorBannerReason: { fontSize: FontSize.xs, color: Colors.textLight },

  autoClockInBanner: {
    flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: 6,
    backgroundColor: '#E3F2FD', borderRadius: BorderRadius.md,
    padding: Spacing.sm, marginBottom: Spacing.sm,
  },
  autoClockInText: { flex: 1, fontSize: FontSize.sm, color: Colors.text },
  undoLink: { fontSize: FontSize.sm, color: Colors.primary, fontWeight: '700' },
  ownStatusLine: { marginTop: Spacing.xs, marginBottom: Spacing.sm },
  ownStatusText: { fontSize: FontSize.sm, color: Colors.text, fontWeight: '500' },
  // De-emphasized on purpose — this is a secondary, occasional-use link
  // sitting below the primary Clock In/Out action, not competing with it.
  missedClockInLink: {
    flexDirection: 'row', alignItems: 'center', gap: 6,
    paddingVertical: Spacing.xs, justifyContent: 'center', marginTop: Spacing.xs,
  },
  kmBanner: {
    backgroundColor: Colors.warningLight, borderRadius: BorderRadius.lg,
    padding: Spacing.md, marginBottom: Spacing.md, gap: Spacing.sm,
  },
  kmBannerHead: { flexDirection: 'row', alignItems: 'center', gap: Spacing.sm },
  kmBannerText: { flex: 1, fontSize: FontSize.md, fontWeight: '700', color: Colors.text },
  kmBannerBtn: {
    flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: Spacing.sm,
    minHeight: 52, borderRadius: BorderRadius.md, backgroundColor: Colors.primary,
  },
  kmBannerBtnText: { fontSize: FontSize.md, fontWeight: '700', color: Colors.textOnPrimary },
  addKmLink: {
    flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: Spacing.xs,
    minHeight: 48, marginTop: Spacing.xs,
  },
  addKmLinkText: { fontSize: FontSize.md, fontWeight: '700', color: Colors.primary },
  missedClockInText: { fontSize: FontSize.xs, color: Colors.textLight, fontWeight: '500' },
  missedClockInSentText: { fontSize: FontSize.sm, color: Colors.textLight, textAlign: 'center', paddingVertical: Spacing.sm },

  section: {
    backgroundColor: Colors.surface, borderRadius: BorderRadius.lg,
    padding: Spacing.md, marginBottom: Spacing.md,
  },
  sectionTitle: { fontSize: FontSize.md, fontWeight: '700', color: Colors.text, marginBottom: Spacing.sm },

  requestCard: {
    flexDirection: 'row', alignItems: 'center', padding: Spacing.sm,
    borderBottomWidth: 1, borderColor: Colors.border,
  },
  requestName: { fontSize: FontSize.md, fontWeight: '600', color: Colors.text },
  requestReason: { fontSize: FontSize.sm, color: Colors.textLight },
  requestTime: { fontSize: FontSize.xs, color: Colors.textLight, marginTop: 2 },
  requestActions: { flexDirection: 'row' },
  reqBtn: {
    width: 36, height: 36, borderRadius: 18,
    justifyContent: 'center', alignItems: 'center',
  },

  quickLinks: {
    flexDirection: 'row', flexWrap: 'wrap', gap: Spacing.sm, marginBottom: Spacing.md,
  },
  quickLink: {
    flexDirection: 'row', alignItems: 'center', justifyContent: 'center',
    gap: 6, backgroundColor: Colors.surface, paddingVertical: Spacing.sm, paddingHorizontal: Spacing.md,
    borderRadius: BorderRadius.md, shadowColor: '#000', shadowOpacity: 0.04, shadowRadius: 4, elevation: 1,
    minWidth: '30%',
  },
  quickLinkText: { fontSize: FontSize.sm, fontWeight: '600', color: Colors.text },

  historyRow: {
    flexDirection: 'row', alignItems: 'center', paddingVertical: Spacing.sm,
    borderBottomWidth: 1, borderColor: Colors.border,
  },
  historyDate: { width: 50, alignItems: 'center' },
  historyDay: { fontSize: FontSize.xs, color: Colors.textLight, fontWeight: '600' },
  historyDateText: { fontSize: FontSize.xs, color: Colors.text },
  historyInfo: { flex: 1, marginLeft: Spacing.sm },
  historyTime: { fontSize: FontSize.sm, color: Colors.text, fontWeight: '500' },
  historyFlags: { flexDirection: 'row', gap: 4, marginTop: 2 },
  historyHours: { fontSize: FontSize.sm, fontWeight: '700', color: Colors.primary },

  emptyText: { fontSize: FontSize.sm, color: Colors.textLight, textAlign: 'center', paddingVertical: Spacing.lg },

  liveTimeContainer: {
    alignItems: 'center', marginVertical: Spacing.sm,
    paddingVertical: Spacing.sm, backgroundColor: Colors.background,
    borderRadius: BorderRadius.md,
  },
  liveTimeText: { fontSize: FontSize.hero, fontWeight: '800', color: Colors.primary, letterSpacing: 1 },
  liveDateText: { fontSize: FontSize.sm, color: Colors.textSecondary, marginTop: 2 },

  modalOverlay: {
    flex: 1, backgroundColor: 'rgba(0,0,0,0.5)',
    justifyContent: 'center', alignItems: 'center', padding: Spacing.lg,
  },
  modalContent: {
    backgroundColor: Colors.surface, borderRadius: BorderRadius.lg,
    padding: Spacing.lg, width: '100%', maxWidth: 400,
  },
  modalTitle: { fontSize: FontSize.lg, fontWeight: '700', color: Colors.text, marginBottom: Spacing.md },
  modalInput: {
    borderWidth: 1, borderColor: Colors.border, borderRadius: BorderRadius.md,
    padding: Spacing.sm, fontSize: FontSize.md, color: Colors.text,
    minHeight: 80, textAlignVertical: 'top', marginBottom: Spacing.md,
  },
  modalActions: { flexDirection: 'row', justifyContent: 'flex-end', gap: Spacing.sm },
  modalCancel: { paddingVertical: 10, paddingHorizontal: 20 },
  modalCancelText: { fontSize: FontSize.md, color: Colors.textLight },
  modalSubmit: {
    backgroundColor: Colors.warning, paddingVertical: 10, paddingHorizontal: 20,
    borderRadius: BorderRadius.md,
  },
  modalSubmitText: { fontSize: FontSize.md, fontWeight: '700', color: '#fff' },

  // Today's Log Timeline
  todayLogSection: { marginTop: Spacing.md, borderTopWidth: 1, borderColor: Colors.border, paddingTop: Spacing.md },
  todayLogTitle: { fontSize: FontSize.sm, fontWeight: '700', color: Colors.text },
  todayLogTotal: { fontSize: FontSize.xs, color: Colors.primary, fontWeight: '600', marginBottom: Spacing.sm },
  logEntry: { flexDirection: 'row', minHeight: 44 },
  logTimeline: { width: 24, alignItems: 'center' },
  logDot: { width: 10, height: 10, borderRadius: 5, marginTop: 6 },
  logLine: { width: 2, flex: 1, backgroundColor: Colors.border, marginVertical: 2 },
  logContent: { flex: 1, marginLeft: Spacing.sm, paddingBottom: Spacing.sm },
  logTimeRow: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  logTimeIn: { fontSize: FontSize.sm, fontWeight: '600', color: Colors.secondary },
  logTimeOut: { fontSize: FontSize.sm, fontWeight: '600', color: Colors.text },
  logHours: { fontSize: FontSize.xs, color: Colors.primary, fontWeight: '600', marginLeft: 'auto' },
  logFlags: { flexDirection: 'row', gap: 4, marginTop: 2, flexWrap: 'wrap' },
  logLocation: { fontSize: FontSize.xs, color: Colors.textLight },
});

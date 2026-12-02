import React, { useState, useCallback, useEffect, useRef } from 'react';
import { TouchableOpacity, View, Text, StyleSheet } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useFocusEffect } from '@react-navigation/native';
import useLiveRefresh from '../hooks/useLiveRefresh';
import api from '../services/api';
import { useAuth } from '../context/AuthContext';
import { useLive } from '../context/LiveContext';
import { useAlerts } from '../context/AlertContext';
import { Colors, FontSize } from '../constants/theme';

export default function NotificationBell({ navigation }) {
  const { user } = useAuth();
  const { subscribeNotifications } = useLive();
  const { cleared } = useAlerts();
  const [count, setCount] = useState(0);
  const asked = useRef(0); // only the newest answer counts

  // The number comes only from the count route: for people who get urgent
  // alerts it counts those alone. The list's own total counts everything.
  const fetchCount = useCallback(async () => {
    if (!user) return;
    asked.current += 1;
    const mine = asked.current;
    try {
      const res = await api.getUnreadCount();
      if (asked.current === mine) setCount(res.data?.count || 0);
    } catch {}
  }, [user?.id]);
  useEffect(() => () => { asked.current = -1; }, []);

  useFocusEffect(useCallback(() => { fetchCount(); }, [fetchCount]));

  // A write creates a notification, so listen to every kind.
  useLiveRefresh(['order', 'delivery', 'order_request', 'production'], () => fetchCount());

  // Any live notice (new alert, an alert answered elsewhere, a read) changes the number.
  useEffect(() => subscribeNotifications(() => fetchCount()), [subscribeNotifications, fetchCount]);
  // An alert answered on this device (banner or list) changes it at once.
  useEffect(() => { if (cleared.seq > 0) fetchCount(); }, [cleared.seq, fetchCount]);

  return (
    <TouchableOpacity
      style={styles.bell}
      onPress={() => navigation.navigate('Notifications')}
      accessibilityRole="button"
      accessibilityLabel={count > 0 ? `Notifications, ${count} need you` : 'Notifications'}
      hitSlop={{ top: 12, bottom: 12, left: 12, right: 12 }}
    >
      <Ionicons name={count > 0 ? 'notifications' : 'notifications-outline'} size={26} color={Colors.text} />
      {count > 0 && (
        <View style={styles.badge}>
          <Text style={styles.badgeText}>{count > 99 ? '99+' : count}</Text>
        </View>
      )}
    </TouchableOpacity>
  );
}

const styles = StyleSheet.create({
  bell: { marginRight: 8, minWidth: 48, minHeight: 48, justifyContent: 'center', alignItems: 'center' },
  badge: {
    position: 'absolute', top: 6, right: 4,
    backgroundColor: Colors.error || '#F44336',
    borderRadius: 8, minWidth: 20, height: 20,
    justifyContent: 'center', alignItems: 'center',
    paddingHorizontal: 3,
  },
  badgeText: { fontSize: 12, fontWeight: '800', color: '#fff' },
});

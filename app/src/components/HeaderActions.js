import React from 'react';
import { View, TouchableOpacity } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useAuth } from '../context/AuthContext';
import { canBrowseGallery } from '../utils/gallery';
import { Colors } from '../constants/theme';
import NotificationBell from './NotificationBell';
import SwitchUserButton from './SwitchUserButton';
import { ShiftCodeButton } from './ShiftCodeTile';

// Combines the notification bell with the counter-lock button (2026-09-13,
// staff-ux fix). Before this, a handful of "home" screens (Dashboard,
// Profile, and their delivery_partner/customer equivalents) set headerRight
// to JUST NotificationBell, silently replacing SwitchUserButton — the
// default every OTHER screen gets via stackScreenOptions in
// MainNavigator.js. SwitchUserButton already renders null for every role
// that isn't a shared-device staff role (see its own file), so this is
// always safe to render everywhere the bell shows, not just on screens a
// staff member happens to reach.
export default function HeaderActions({ navigation, showGallery = false }) {
  const { user, locked, shiftCard } = useAuth();
  // Gallery button: only where the screen says so (the Dashboard) and only for gallery roles.
  const gallery = showGallery && user && canBrowseGallery(user.role);
  return (
    <View style={{ flexDirection: 'row', alignItems: 'center' }}>
      {/* Approved shop device only (renders nothing elsewhere): opens the
          Start shift code on its own page instead of filling the dashboard. */}
      {showGallery ? <ShiftCodeButton compact hidden={locked || !!shiftCard} /> : null}
      {gallery ? (
        <TouchableOpacity
          onPress={() => navigation.navigate('Gallery')}
          accessibilityRole="button"
          accessibilityLabel="Open the design gallery"
          style={{ minWidth: 48, minHeight: 48, alignItems: 'center', justifyContent: 'center' }}
        >
          <Ionicons name="images-outline" size={24} color={Colors.text} />
        </TouchableOpacity>
      ) : null}
      <NotificationBell navigation={navigation} />
      <SwitchUserButton />
    </View>
  );
}

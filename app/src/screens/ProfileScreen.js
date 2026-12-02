import React, { useState, useCallback } from 'react';
import { View, Text, StyleSheet, ScrollView, TouchableOpacity, Platform, ActivityIndicator } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useNavigation, useFocusEffect } from '@react-navigation/native';
import { useAuth } from '../context/AuthContext';
import Input from '../components/Input';
import Button from '../components/Button';
import api from '../services/api';
import DismissKeyboard from '../components/DismissKeyboard';
import { Colors, FontSize, Spacing, BorderRadius } from '../constants/theme';
import { appAlert } from '../utils/alert';
import { myMoneySummary, rupeesText } from '../utils/staffMoney';
import { myKmMoney } from '../utils/riderKm';

// Who has "My money" (spec 5.1): GET /staff-money/mine answers these roles.
const MY_MONEY_ROLES = ['manager', 'employee', 'counter_staff', 'florist_staff', 'delivery_partner'];

export default function ProfileScreen() {
  const navigation = useNavigation();
  const { user, updateUser, logout } = useAuth();

  const [loggingOut, setLoggingOut] = useState(false);
  const [isEditing, setIsEditing] = useState(false);
  const [name, setName] = useState(user?.name || '');
  const [bio, setBio] = useState(user?.bio || '');
  const [loading, setLoading] = useState(false);

  // Password change
  const [showPasswordForm, setShowPasswordForm] = useState(false);
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [passwordLoading, setPasswordLoading] = useState(false);

  // My money (spec 4.5, 5.8): only the caller's own figures.
  const showMyMoney = MY_MONEY_ROLES.includes(user?.role);
  const [myMoney, setMyMoney] = useState(null);
  // Riders: My km money (rider km account spec 10), from the same call.
  const [myKm, setMyKm] = useState(null);
  const [myMoneyState, setMyMoneyState] = useState('loading'); // loading | ok | error
  const loadMyMoney = useCallback(async () => {
    if (!showMyMoney) return;
    setMyMoneyState((st) => (st === 'ok' ? 'ok' : 'loading'));
    try {
      const res = await api.getMyStaffMoney();
      setMyMoney(myMoneySummary(res && res.data));
      setMyKm(myKmMoney(res && res.data && res.data.km));
      setMyMoneyState('ok');
    } catch (e) {
      setMyMoneyState('error');
    }
  }, [showMyMoney]);
  useFocusEffect(useCallback(() => { loadMyMoney(); }, [loadMyMoney]));

  // My pay: the row shows only for a person on the pay account (checked once
  // each time this screen is opened). Any failure just hides the row.
  const canHavePay = !!user && user.role !== 'customer' && user.role !== 'helper' && user.role !== 'owner';
  const [onPayAccount, setOnPayAccount] = useState(false);
  useFocusEffect(useCallback(() => {
    if (!canHavePay) return undefined;
    let live = true;
    api.getMyPay().then((res) => { if (live) setOnPayAccount(!!(res && res.data && res.data.on_account)); })
      .catch(() => { if (live) setOnPayAccount(false); });
    return () => { live = false; };
  }, [canHavePay]));

  const handleSaveProfile = async () => {
    if (!name.trim()) {
      appAlert('Error', 'Name cannot be empty');
      return;
    }
    setLoading(true);
    try {
      await updateUser({ name: name.trim(), bio: bio.trim() });
      setIsEditing(false);
      appAlert('Success', 'Profile updated!');
    } catch (err) {
      appAlert('Error', err.message);
    } finally {
      setLoading(false);
    }
  };

  const handleChangePassword = async () => {
    if (!currentPassword || !newPassword) {
      appAlert('Error', 'Please fill in both fields');
      return;
    }
    if (newPassword.length < 6) {
      appAlert('Error', 'New password must be at least 6 characters');
      return;
    }
    setPasswordLoading(true);
    try {
      await api.changePassword(currentPassword, newPassword);
      setShowPasswordForm(false);
      setCurrentPassword('');
      setNewPassword('');
      appAlert('Success', 'Password changed successfully!');
    } catch (err) {
      appAlert('Error', err.message);
    } finally {
      setPasswordLoading(false);
    }
  };

  // Can take up to 3 seconds on the installed app (phone alerts stop first).
  const doLogout = async () => {
    setLoggingOut(true);
    try { await logout(); } finally { setLoggingOut(false); }
  };

  const handleLogout = () => {
    appAlert('Logout', 'Are you sure you want to log out?', [
      { text: 'Cancel', style: 'cancel' },
      { text: 'Logout', style: 'destructive', onPress: doLogout },
    ]);
  };

  return (
    <DismissKeyboard>
    <ScrollView style={styles.container} contentContainerStyle={styles.content}
      keyboardShouldPersistTaps="handled" keyboardDismissMode="on-drag"
    >
      {/* Avatar */}
      <View style={styles.avatarSection}>
        <View style={styles.avatar}>
          <Text style={styles.avatarText}>
            {user?.name?.charAt(0)?.toUpperCase() || '?'}
          </Text>
        </View>
        <Text style={styles.userName}>{user?.name}</Text>
        <Text style={styles.userEmail}>{user?.email}</Text>
      </View>

      {/* Profile Section */}
      <View style={styles.section}>
        <View style={styles.sectionHeader}>
          <Text style={styles.sectionTitle}>Profile</Text>
          {!isEditing && (
            <TouchableOpacity onPress={() => setIsEditing(true)}>
              <Ionicons name="create-outline" size={20} color={Colors.primary} />
            </TouchableOpacity>
          )}
        </View>

        {isEditing ? (
          <>
            <Input
              label="Name"
              value={name}
              onChangeText={setName}
              placeholder="Your name"
              autoCapitalize="words"
            />
            <Input
              label="Bio"
              value={bio}
              onChangeText={setBio}
              placeholder="Tell us about yourself"
              multiline
              numberOfLines={3}
            />
            <View style={styles.editActions}>
              <Button
                title="Cancel"
                variant="outline"
                size="sm"
                onPress={() => {
                  setIsEditing(false);
                  setName(user?.name || '');
                  setBio(user?.bio || '');
                }}
                style={styles.editBtn}
              />
              <Button
                title="Save"
                size="sm"
                onPress={handleSaveProfile}
                loading={loading}
                style={styles.editBtn}
              />
            </View>
          </>
        ) : (
          <View style={styles.profileInfo}>
            <View style={styles.infoRow}>
              <Ionicons name="person-outline" size={18} color={Colors.textSecondary} />
              <Text style={styles.infoText}>{user?.name}</Text>
            </View>
            <View style={styles.infoRow}>
              <Ionicons name="mail-outline" size={18} color={Colors.textSecondary} />
              <Text style={styles.infoText}>{user?.email}</Text>
            </View>
            {user?.bio ? (
              <View style={styles.infoRow}>
                <Ionicons name="document-text-outline" size={18} color={Colors.textSecondary} />
                <Text style={styles.infoText}>{user.bio}</Text>
              </View>
            ) : null}
          </View>
        )}
      </View>

      {/* My pay (only for a person on the pay account) */}
      {onPayAccount && (
        <View style={styles.section}>
          <TouchableOpacity
            style={[styles.moneyRow, { borderTopWidth: 0, minHeight: 56 }]}
            onPress={() => navigation.navigate('MyPay')}
            accessibilityRole="button"
            accessibilityLabel="My pay"
          >
            <Text style={[styles.sectionTitle, { flex: 1 }]}>My pay</Text>
            <Ionicons name="chevron-forward" size={22} color={Colors.textSecondary} />
          </TouchableOpacity>
        </View>
      )}

      {/* My money */}
      {showMyMoney && (
        <View style={styles.section}>
          <Text style={[styles.sectionTitle, { marginBottom: Spacing.sm }]}>My money</Text>
          {myMoneyState === 'loading' && !myMoney ? (
            <ActivityIndicator color={Colors.primary} style={{ paddingVertical: Spacing.md }} />
          ) : myMoneyState === 'error' && !myMoney ? (
            <TouchableOpacity style={styles.moneyRow} onPress={loadMyMoney} accessibilityRole="button">
              <Text style={styles.moneyError}>Couldn't load your money. Tap to try again.</Text>
            </TouchableOpacity>
          ) : myMoney ? (
            <>
              <View style={styles.moneyRow}>
                <Text style={styles.moneyLabel}>Salary advances this month</Text>
                <Text style={styles.moneyValue}>{rupeesText(myMoney.advancesMonth)}</Text>
              </View>
              {myMoney.advanceRows.map((r) => (
                <View key={r.id} style={styles.moneySubRow}>
                  <Text style={styles.moneySub}>{r.text}</Text>
                  {r.note ? <Text style={styles.moneySub}>{r.note}</Text> : null}
                </View>
              ))}
              {myMoney.advancesUnpaid > 0 && (
                <View style={styles.moneyRow}>
                  <Text style={styles.moneyLabel}>Not yet taken from pay</Text>
                  <Text style={styles.moneyValue}>{rupeesText(myMoney.advancesUnpaid)}</Text>
                </View>
              )}
              <View style={styles.moneyRow}>
                <Text style={styles.moneyLabel}>Shopping money with you</Text>
                <Text style={styles.moneyValue}>{rupeesText(myMoney.shoppingHeld)}</Text>
              </View>
              <View style={styles.moneyRow}>
                <Text style={styles.moneyLabel}>Shop owes you</Text>
                <Text style={styles.moneyValue}>{rupeesText(myMoney.owed)}</Text>
              </View>
              <TouchableOpacity
                style={styles.moneyRow}
                onPress={() => navigation.navigate('SalaryAdvances')}
                accessibilityRole="button"
                accessibilityLabel="Ask for a salary advance"
              >
                <Text style={styles.moneyLinkText}>Ask for a salary advance</Text>
                <Ionicons name="chevron-forward" size={20} color={Colors.textSecondary} />
              </TouchableOpacity>
            </>
          ) : null}
        </View>
      )}

      {/* My km money (riders only; read-only) */}
      {showMyMoney && myKm && (
        <View style={styles.section}>
          <Text style={[styles.sectionTitle, { marginBottom: Spacing.sm }]}>My km money</Text>
          <View style={styles.kmRow}>
            <Text style={styles.kmLine}>{myKm.notSettled}</Text>
            {myKm.taken ? <Text style={styles.kmLine}>{myKm.taken}</Text> : null}
            <Text style={styles.kmBalance}>{myKm.balance}</Text>
          </View>
          {myKm.past.length > 0 && (
            <View style={styles.kmRow}>
              <Text style={styles.kmSubhead}>Past settlements</Text>
              {myKm.past.map((p) => (
                <Text key={p.id} style={styles.kmLine}>{p.text}</Text>
              ))}
            </View>
          )}
          <TouchableOpacity
            style={[styles.moneyRow, styles.kmLink]}
            onPress={() => navigation.navigate('RiderKm', { mine: true })}
            accessibilityRole="button"
            accessibilityLabel="See my km readings"
          >
            <Text style={styles.moneyLinkText}>Readings</Text>
            <Ionicons name="chevron-forward" size={20} color={Colors.textSecondary} />
          </TouchableOpacity>
        </View>
      )}

      {/* Change Password */}
      <View style={styles.section}>
        <TouchableOpacity
          style={styles.sectionHeader}
          onPress={() => setShowPasswordForm(!showPasswordForm)}
        >
          <Text style={styles.sectionTitle}>Change Password</Text>
          <Ionicons
            name={showPasswordForm ? 'chevron-up' : 'chevron-down'}
            size={20}
            color={Colors.textSecondary}
          />
        </TouchableOpacity>

        {showPasswordForm && (
          <>
            <Input
              label="Current Password"
              value={currentPassword}
              onChangeText={setCurrentPassword}
              placeholder="Enter current password"
              secureTextEntry
            />
            <Input
              label="New Password"
              value={newPassword}
              onChangeText={setNewPassword}
              placeholder="At least 6 characters"
              secureTextEntry
            />
            <Button
              title="Update Password"
              onPress={handleChangePassword}
              loading={passwordLoading}
              size="sm"
            />
          </>
        )}
      </View>

      {/* Customers moved to the dashboard (2026-10-31): it is a daily work
          page, not a profile setting. */}

      {/* Logout */}
      <Button
        title={loggingOut ? 'Logging out...' : 'Log Out'}
        disabled={loggingOut}
        variant="danger"
        onPress={handleLogout}
        icon={<Ionicons name="log-out-outline" size={20} color={Colors.white} />}
        style={styles.logoutButton}
      />

      <Text style={styles.versionText}>Naman v1.0.0</Text>
    </ScrollView>
    </DismissKeyboard>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: Colors.background,
  },
  content: {
    padding: Spacing.lg,
    paddingBottom: Spacing.xxl,
  },
  avatarSection: {
    alignItems: 'center',
    marginBottom: Spacing.xl,
  },
  avatar: {
    width: 80,
    height: 80,
    borderRadius: 40,
    backgroundColor: Colors.primary,
    justifyContent: 'center',
    alignItems: 'center',
    marginBottom: Spacing.sm,
  },
  avatarText: {
    fontSize: FontSize.xxl,
    fontWeight: '700',
    color: Colors.white,
  },
  userName: {
    fontSize: FontSize.xl,
    fontWeight: '700',
    color: Colors.text,
  },
  userEmail: {
    fontSize: FontSize.sm,
    color: Colors.textSecondary,
    marginTop: 2,
  },
  section: {
    backgroundColor: Colors.surface,
    borderRadius: BorderRadius.lg,
    padding: Spacing.md,
    marginBottom: Spacing.md,
    shadowColor: Colors.black,
    shadowOffset: { width: 0, height: 1 },
    shadowOpacity: 0.05,
    shadowRadius: 3,
    elevation: 1,
  },
  sectionHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: Spacing.md,
  },
  sectionTitle: {
    fontSize: FontSize.lg,
    fontWeight: '600',
    color: Colors.text,
  },
  profileInfo: {
    gap: Spacing.sm,
  },
  infoRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.sm,
  },
  infoText: {
    fontSize: FontSize.md,
    color: Colors.text,
    flex: 1,
  },
  editActions: {
    flexDirection: 'row',
    gap: Spacing.sm,
    marginTop: Spacing.sm,
  },
  editBtn: {
    flex: 1,
  },
  logoutButton: {
    marginTop: Spacing.md,
  },
  moneyRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    minHeight: 44,
    paddingVertical: Spacing.xs,
    borderTopWidth: 1,
    borderTopColor: Colors.border,
    gap: Spacing.sm,
  },
  moneyLabel: { flex: 1, fontSize: FontSize.md, color: Colors.text },
  moneyValue: { fontSize: FontSize.md, fontWeight: '600', color: Colors.text },
  moneySubRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    paddingLeft: Spacing.md,
    paddingBottom: Spacing.xs,
    gap: Spacing.sm,
  },
  moneySub: { fontSize: FontSize.sm, color: Colors.textSecondary },
  moneyError: { flex: 1, fontSize: FontSize.md, color: Colors.textSecondary },
  moneyLinkText: { flex: 1, fontSize: FontSize.md, color: Colors.text },
  kmRow: { borderTopWidth: 1, borderTopColor: Colors.border, paddingVertical: Spacing.sm, gap: Spacing.xs },
  kmLine: { fontSize: FontSize.md, color: Colors.text, fontVariant: ['tabular-nums'] },
  kmBalance: { fontSize: FontSize.lg, fontWeight: '700', color: Colors.text, fontVariant: ['tabular-nums'] },
  kmLink: { minHeight: 48 },
  kmSubhead: { fontSize: FontSize.md, fontWeight: '600', color: Colors.textSecondary },
  versionText: {
    textAlign: 'center',
    fontSize: FontSize.xs,
    color: Colors.textLight,
    marginTop: Spacing.lg,
  },
});

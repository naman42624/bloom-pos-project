import React, { useState, useCallback, useEffect, useRef } from 'react';
import {
  View, Text, StyleSheet, ScrollView, TextInput, TouchableOpacity, ActivityIndicator, Switch, Image,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import * as ImagePicker from 'expo-image-picker';
import api from '../services/api';
import { useAuth } from '../context/AuthContext';
import Button from '../components/Button';
import { showConfirm } from '../utils/alert';
import { parseServerDate } from '../utils/datetime';
import {
  TAG_GROUP_LABELS, TAG_GROUP_ORDER, formatBytes, mediaUrl,
  GALLERY_ROLE_CHOICES, parseGalleryRoles, toggleGalleryRole,
} from '../utils/gallery';
import { Colors, FontSize, Spacing, BorderRadius, TouchTarget } from '../constants/theme';

const EXPIRY_CHOICES = [
  { value: '7', label: '7 days' },
  { value: '30', label: '30 days' },
  { value: '90', label: '90 days' },
  { value: '0', label: 'Never' },
];

// The server's own words if it sent a short one, else our fallback.
const problem = (err, fallback) => (err && (err.raw_message || err.message)) || fallback;

// "7 Dec, 2:10 am" in the shop's time zone
export function formatBackupTime(iso) {
  const d = parseServerDate(iso);
  if (!d) return '';
  return d
    .toLocaleString('en-IN', { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit', hour12: true, timeZone: 'Asia/Kolkata' })
    .replace(/\s?(AM|PM)$/, (m) => m.toLowerCase());
}

function IconBtn({ name, label, onPress, disabled, color }) {
  return (
    <TouchableOpacity
      onPress={onPress}
      disabled={disabled}
      accessibilityRole="button"
      accessibilityLabel={label}
      style={[styles.iconBtn, disabled && { opacity: 0.3 }]}
    >
      <Ionicons name={name} size={22} color={color || Colors.text} />
    </TouchableOpacity>
  );
}

function TypeRow({ type, index, count, onSave, onMove }) {
  const [name, setName] = useState(type.name);
  const [prefix, setPrefix] = useState(type.code_prefix);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const locked = type.design_count > 0;
  const changed = name.trim() !== type.name || prefix.trim().toUpperCase() !== type.code_prefix;

  const save = async () => {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      const body = { id: type.id, name: name.trim() };
      if (!locked) body.code_prefix = prefix.trim();
      await onSave(body);
    } catch (err) {
      setError(problem(err, 'Could not save this type. Try again.'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <View style={styles.card}>
      <View style={styles.row}>
        <View style={{ flex: 1 }}>
          <Text style={styles.label}>Name</Text>
          <TextInput
            style={styles.input}
            value={name}
            onChangeText={setName}
            maxLength={40}
            accessibilityLabel={`Name of type ${type.name}`}
          />
        </View>
        <View style={{ width: 96, marginLeft: Spacing.sm }}>
          <Text style={styles.label}>Code letters</Text>
          <TextInput
            style={[styles.input, locked && styles.inputDisabled]}
            value={prefix}
            onChangeText={(t) => setPrefix(t.toUpperCase())}
            editable={!locked}
            maxLength={4}
            autoCapitalize="characters"
            accessibilityLabel={`Code letters of type ${type.name}`}
          />
        </View>
        <View style={styles.arrows}>
          <IconBtn name="chevron-up" label={`Move ${type.name} up`} onPress={() => onMove(index, -1)} disabled={index === 0} />
          <IconBtn name="chevron-down" label={`Move ${type.name} down`} onPress={() => onMove(index, 1)} disabled={index === count - 1} />
        </View>
      </View>
      {locked ? (
        <Text style={styles.hint}>{type.design_count === 1 ? '1 design uses' : `${type.design_count} designs use`} this type, so the code letters cannot change.</Text>
      ) : null}
      {error ? <Text style={styles.error} accessibilityLiveRegion="polite">{error}</Text> : null}
      {changed ? (
        <Button title={busy ? 'Saving…' : 'Save'} onPress={save} disabled={busy} style={{ marginTop: Spacing.sm }} />
      ) : null}
    </View>
  );
}

function TagRow({ tag, onRename, onDelete }) {
  const [editing, setEditing] = useState(false);
  const [name, setName] = useState(tag.name);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const save = async () => {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      await onRename(tag, name.trim());
      setEditing(false);
    } catch (err) {
      setError(problem(err, 'Could not rename this tag. Try again.'));
    } finally {
      setBusy(false);
    }
  };

  if (editing) {
    return (
      <View style={styles.tagRow}>
        <View style={styles.tagLine}>
          <TextInput
            style={[styles.input, { flex: 1 }]}
            value={name}
            onChangeText={setName}
            maxLength={40}
            autoFocus
            accessibilityLabel={`New name for tag ${tag.name}`}
          />
          <IconBtn name="checkmark" label="Save tag name" onPress={save} disabled={busy || !name.trim()} color={Colors.success} />
          <IconBtn name="close" label="Cancel" onPress={() => { setEditing(false); setName(tag.name); setError(''); }} />
        </View>
        {error ? <Text style={styles.error} accessibilityLiveRegion="polite">{error}</Text> : null}
      </View>
    );
  }
  return (
    <View style={[styles.tagRow, styles.tagLine]}>
      <Text style={styles.tagName}>{tag.name}</Text>
      <Text style={styles.tagCount}>{tag.design_count}</Text>
      <IconBtn name="create-outline" label={`Rename tag ${tag.name}`} onPress={() => setEditing(true)} />
      <IconBtn name="trash-outline" label={`Delete tag ${tag.name}`} onPress={() => onDelete(tag)} color={Colors.danger} />
    </View>
  );
}

function AddTag({ group, onAdd }) {
  const [name, setName] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const add = async () => {
    if (busy || !name.trim()) return;
    setBusy(true);
    setError('');
    try {
      await onAdd(group, name.trim());
      setName('');
    } catch (err) {
      setError(problem(err, 'Could not add the tag. Try again.'));
    } finally {
      setBusy(false);
    }
  };
  return (
    <View style={{ marginTop: Spacing.xs }}>
      <View style={styles.row}>
        <TextInput
          style={[styles.input, { flex: 1 }]}
          value={name}
          onChangeText={setName}
          maxLength={40}
          placeholder={`Add a ${TAG_GROUP_LABELS[group].toLowerCase()} tag`}
          placeholderTextColor={Colors.textLight}
          onSubmitEditing={add}
          accessibilityLabel={`Add a ${TAG_GROUP_LABELS[group]} tag`}
        />
        <IconBtn name="add-circle" label={`Add ${TAG_GROUP_LABELS[group]} tag`} onPress={add} disabled={busy || !name.trim()} color={Colors.primary} />
      </View>
      {error ? <Text style={styles.error} accessibilityLiveRegion="polite">{error}</Text> : null}
    </View>
  );
}

export default function GallerySettingsScreen() {
  const { user } = useAuth();
  const isOwner = !!user && user.role === 'owner';
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [types, setTypes] = useState([]);
  const [tags, setTags] = useState([]);
  const [phone, setPhone] = useState('');
  const [savedPhone, setSavedPhone] = useState('');
  const [phoneError, setPhoneError] = useState('');
  const [phoneSaved, setPhoneSaved] = useState(false);
  const [phoneBusy, setPhoneBusy] = useState(false);
  const [days, setDays] = useState('30');
  const [daysError, setDaysError] = useState('');
  const [backup, setBackup] = useState({ known: false, last_ok: null, gallery_bytes: null });
  const [typeError, setTypeError] = useState('');
  const [newName, setNewName] = useState('');
  const [newPrefix, setNewPrefix] = useState('');
  const [newError, setNewError] = useState('');
  const [newBusy, setNewBusy] = useState(false);
  const [tagError, setTagError] = useState('');
  const [wmOn, setWmOn] = useState(true);
  const [wmHasLogo, setWmHasLogo] = useState(false);
  const [wmPreview, setWmPreview] = useState('');
  const [wmBusy, setWmBusy] = useState('');
  const [wmError, setWmError] = useState('');
  const wmLock = useRef(false);
  const [galleryRoles, setGalleryRoles] = useState(undefined); // the setting's value
  const [rolesError, setRolesError] = useState('');
  const rolesLock = useRef(false);

  const refreshPreview = useCallback(async () => {
    try {
      const r = await api.galleryWatermarkPreview();
      setWmPreview(r && r.url ? `${mediaUrl(r.url)}?t=${Date.now()}` : '');
      setWmError('');
    } catch (err) {
      setWmPreview('');
      setWmError(problem(err, "Couldn't make the preview. Try again, or upload the logo again."));
    }
  }, []);

  const load = useCallback(async () => {
    setLoading(true);
    setLoadError('');
    try {
      const [t, g, s] = await Promise.all([api.galleryTypes(), api.galleryTags(), api.getSettings()]);
      setTypes(t.data || []);
      setTags(g.data || []);
      const settings = (s.data && s.data.settings) || {};
      const num = (settings.gallery_whatsapp_number && settings.gallery_whatsapp_number.value) || '';
      setPhone(num);
      setSavedPhone(num);
      const d = String((settings.gallery_link_default_days && settings.gallery_link_default_days.value) || '30');
      setDays(['7', '30', '90', '0'].includes(d) ? d : '30');
      setWmOn(!(settings.gallery_watermark_on && String(settings.gallery_watermark_on.value).trim() === '0'));
      setWmHasLogo(!!(settings.gallery_watermark_logo && String(settings.gallery_watermark_logo.value || '').trim()));
      setGalleryRoles(settings.gallery_roles ? settings.gallery_roles.value : undefined);
    } catch (_err) {
      setLoadError('Could not load the gallery settings. Check your connection and tap Try again.');
      setLoading(false);
      return;
    }
    try {
      const b = await api.galleryBackupStatus();
      setBackup({ known: true, last_ok: (b.data && b.data.last_ok) || null, gallery_bytes: b.data && typeof b.data.gallery_bytes === 'number' ? b.data.gallery_bytes : null });
    } catch (_err) {
      setBackup({ known: false, last_ok: null, gallery_bytes: null });
    }
    setLoading(false);
  }, []);

  useEffect(() => { load(); }, [load]);
  useEffect(() => { if (isOwner && !loading && !loadError) refreshPreview(); }, [isOwner, loading, loadError, refreshPreview]);

  const reloadTypes = async () => {
    const t = await api.galleryTypes();
    setTypes(t.data || []);
  };
  const reloadTags = async () => {
    const g = await api.galleryTags();
    setTags(g.data || []);
  };

  const saveType = async (body) => {
    await api.gallerySaveType(body);
    await reloadTypes();
  };

  const moveType = async (index, dir) => {
    const to = index + dir;
    if (to < 0 || to >= types.length) return;
    const next = types.slice();
    [next[index], next[to]] = [next[to], next[index]];
    setTypeError('');
    try {
      for (let i = 0; i < next.length; i += 1) {
        if (Number(next[i].sort_order) !== i + 1) {
          // eslint-disable-next-line no-await-in-loop
          await api.gallerySaveType({ id: next[i].id, sort_order: i + 1 });
        }
      }
    } catch (err) {
      setTypeError(problem(err, 'Could not change the order. Try again.'));
    }
    try { await reloadTypes(); } catch (_e) { /* keep the list we have */ }
  };

  const addType = async () => {
    if (newBusy) return;
    setNewBusy(true);
    setNewError('');
    try {
      await api.gallerySaveType({ name: newName.trim(), code_prefix: newPrefix.trim() });
      setNewName('');
      setNewPrefix('');
      await reloadTypes();
    } catch (err) {
      setNewError(problem(err, 'Could not add the type. Try again.'));
    } finally {
      setNewBusy(false);
    }
  };

  const renameTag = async (tag, name) => {
    await api.galleryRenameTag(tag.id, name);
    await reloadTags();
  };
  const addTag = async (group, name) => {
    await api.galleryCreateTag({ tag_group: group, name });
    await reloadTags();
  };
  const deleteTag = (tag) => {
    setTagError('');
    showConfirm(
      'Delete this tag?',
      `Delete the tag "${tag.name}"? It comes off every design that has it.`,
      async () => {
        try {
          await api.galleryDeleteTag(tag.id);
          await reloadTags();
        } catch (err) {
          setTagError(problem(err, 'Could not delete the tag. Try again.'));
        }
      },
      { confirmLabel: 'Delete', destructive: true },
    );
  };

  const savePhone = async () => {
    if (phoneBusy) return;
    setPhoneBusy(true);
    setPhoneError('');
    setPhoneSaved(false);
    try {
      await api.updateSettings({ gallery_whatsapp_number: phone.trim() });
      const s = await api.getSettings();
      const num = (s.data && s.data.settings && s.data.settings.gallery_whatsapp_number && s.data.settings.gallery_whatsapp_number.value) || '';
      setPhone(num);
      setSavedPhone(num);
      setPhoneSaved(true);
    } catch (err) {
      setPhoneError(problem(err, 'Could not save the number. Try again.'));
    } finally {
      setPhoneBusy(false);
    }
  };

  // Watermark (owner only). One action at a time; each says plainly what went wrong.
  const wmRun = async (label, work) => {
    if (wmLock.current) return;
    wmLock.current = true;
    setWmBusy(label);
    setWmError('');
    try {
      await work();
      await refreshPreview();
    } catch (err) {
      setWmError(problem(err, 'Could not save. Check the internet and try again.'));
    } finally {
      wmLock.current = false;
      setWmBusy('');
    }
  };
  const toggleWm = (value) => {
    const before = wmOn;
    setWmOn(value);
    return wmRun('Saving…', async () => {
      try { await api.updateSettings({ gallery_watermark_on: value ? '1' : '0' }); } catch (err) { setWmOn(before); throw err; }
    });
  };
  const pickLogo = () => wmRun('Uploading…', async () => {
    const result = await ImagePicker.launchImageLibraryAsync({ mediaTypes: ['images'], quality: 1, allowsEditing: false });
    if (result.canceled || !result.assets || !result.assets.length) return;
    await api.galleryUploadWatermarkLogo(result.assets[0]);
    setWmHasLogo(true);
  });
  const removeLogo = () => {
    showConfirm(
      'Remove the logo?',
      'Customers will see your shop name on the pictures instead.',
      () => wmRun('Removing…', async () => { await api.galleryRemoveWatermarkLogo(); setWmHasLogo(false); }),
      { confirmLabel: 'Remove', destructive: true },
    );
  };

  // Who can see the gallery (owner). Each tick saves at once.
  const tickRole = async (role) => {
    if (rolesLock.current) return;
    rolesLock.current = true;
    const before = galleryRoles;
    const next = toggleGalleryRole(before, role);
    setGalleryRoles(next);
    setRolesError('');
    try {
      await api.updateSettings({ gallery_roles: next });
    } catch (err) {
      setGalleryRoles(before);
      setRolesError(problem(err, 'Could not save. Check the internet and try again.'));
    } finally {
      rolesLock.current = false;
    }
  };

  const pickDays = async (value) => {
    if (value === days) return;
    const before = days;
    setDays(value);
    setDaysError('');
    try {
      await api.updateSettings({ gallery_link_default_days: value });
    } catch (err) {
      setDays(before);
      setDaysError(problem(err, 'Could not save. Try again.'));
    }
  };

  if (loading) {
    return <View style={styles.center}><ActivityIndicator size="large" color={Colors.primary} /></View>;
  }
  if (loadError) {
    return (
      <View style={styles.center}>
        <Text style={styles.muted}>{loadError}</Text>
        <Button title="Try again" onPress={load} style={{ marginTop: Spacing.md }} />
      </View>
    );
  }

  return (
    <ScrollView style={styles.container} contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
      {/* Backup line */}
      {backup.known ? (
        backup.last_ok ? (
          <Text style={styles.backupOk}>Photos last backed up: {formatBackupTime(backup.last_ok)}</Text>
        ) : (
          <Text style={styles.backupBad}>Photos have never been backed up. See the deploy guide §12.2.</Text>
        )
      ) : null}
      {typeof backup.gallery_bytes === 'number' ? (
        <Text style={styles.backupOk}>Gallery photos use {formatBytes(backup.gallery_bytes)} on the server.</Text>
      ) : null}

      {/* Shop WhatsApp number */}
      <Text style={styles.section}>Shop WhatsApp number</Text>
      <Text style={styles.hint}>Customers tap "Ask price" on a design link and it opens a chat with this number.</Text>
      <TextInput
        style={styles.input}
        value={phone}
        onChangeText={(t) => { setPhone(t); setPhoneSaved(false); }}
        keyboardType="phone-pad"
        placeholder="10 digits, or with the country code"
        placeholderTextColor={Colors.textLight}
        accessibilityLabel="Shop WhatsApp number"
      />
      {phoneError ? <Text style={styles.error} accessibilityLiveRegion="polite">{phoneError}</Text> : null}
      {phoneSaved ? <Text style={styles.okText}>Saved.</Text> : null}
      {phone.trim() !== savedPhone ? (
        <Button title={phoneBusy ? 'Saving…' : 'Save number'} onPress={savePhone} disabled={phoneBusy} style={{ marginTop: Spacing.sm }} />
      ) : null}

      {/* Default link expiry */}
      <Text style={styles.section}>Customer links stay open for</Text>
      <View style={styles.chips}>
        {EXPIRY_CHOICES.map((c) => {
          const on = days === c.value;
          return (
            <TouchableOpacity
              key={c.value}
              style={[styles.chip, on && styles.chipOn]}
              onPress={() => pickDays(c.value)}
              accessibilityRole="button"
              accessibilityState={{ selected: on }}
              accessibilityLabel={c.label}
            >
              <Text style={[styles.chipText, on && styles.chipTextOn]}>{c.label}</Text>
            </TouchableOpacity>
          );
        })}
      </View>
      {daysError ? <Text style={styles.error} accessibilityLiveRegion="polite">{daysError}</Text> : null}

      {/* Watermark (owner only) */}
      {isOwner ? (
        <>
          <Text style={styles.section}>Who can see the gallery</Text>
          <Text style={styles.hint}>You can always see it. Counter staff, employees and florists also need to be clocked in.</Text>
          <View style={styles.card}>
            {GALLERY_ROLE_CHOICES.map((c) => {
              const on = parseGalleryRoles(galleryRoles).includes(c.role);
              return (
                <TouchableOpacity
                  key={c.role}
                  style={styles.tickRow}
                  onPress={() => tickRole(c.role)}
                  accessibilityRole="checkbox"
                  accessibilityState={{ checked: on }}
                  accessibilityLabel={c.label}
                >
                  <Ionicons name={on ? 'checkbox' : 'square-outline'} size={26} color={on ? Colors.primary : Colors.textSecondary} />
                  <Text style={styles.tickLabel}>{c.label}</Text>
                </TouchableOpacity>
              );
            })}
          </View>
          {rolesError ? <Text style={styles.error} accessibilityLiveRegion="polite">{rolesError}</Text> : null}

          <Text style={styles.section}>Watermark</Text>
          <Text style={styles.hint}>Pictures your staff see in the app carry your logo and their name. Pictures they show or send to a customer, customer links and order slips carry your logo. This switch changes only the pictures you yourself show or send to a customer.</Text>
          <View style={[styles.card, styles.switchRow]}>
            <Text style={styles.switchLabel}>Put the logo on pictures I show or send to customers</Text>
            <Switch value={wmOn} onValueChange={toggleWm} disabled={!!wmBusy} accessibilityLabel="Put the logo on pictures I show or send to customers" trackColor={{ true: Colors.primary + '80' }} thumbColor={wmOn ? Colors.primary : Colors.textLight} />
          </View>
          <View style={styles.chips}>
            <TouchableOpacity style={styles.chip} onPress={pickLogo} disabled={!!wmBusy} accessibilityRole="button" accessibilityLabel={wmHasLogo ? 'Change logo' : 'Upload logo'}>
              <Text style={styles.chipText}>{wmHasLogo ? 'Change logo' : 'Upload logo'}</Text>
            </TouchableOpacity>
            {wmHasLogo ? (
              <TouchableOpacity style={styles.chip} onPress={removeLogo} disabled={!!wmBusy} accessibilityRole="button" accessibilityLabel="Remove logo">
                <Text style={styles.chipText}>Remove</Text>
              </TouchableOpacity>
            ) : null}
          </View>
          <Text style={[styles.hint, { marginTop: Spacing.sm }]}>No logo? Your shop name is used. A PNG or JPG, 5 MB or smaller.</Text>
          {wmBusy ? <Text style={styles.okText}>{wmBusy}</Text> : null}
          {wmError ? <Text style={styles.error} accessibilityLiveRegion="polite">{wmError}</Text> : null}
          {wmPreview ? (
            <Image source={{ uri: wmPreview }} style={styles.wmPreview} resizeMode="contain" accessibilityLabel="Preview of a watermarked picture" />
          ) : null}
        </>
      ) : null}

      {/* Types */}
      <Text style={styles.section}>Design types</Text>
      <Text style={styles.hint}>Every design gets a code like TR-12 from its type. Use the arrows to change the order staff see.</Text>
      {typeError ? <Text style={styles.error} accessibilityLiveRegion="polite">{typeError}</Text> : null}
      {types.map((t, i) => (
        <TypeRow key={`${t.id}-${t.name}-${t.code_prefix}`} type={t} index={i} count={types.length} onSave={saveType} onMove={moveType} />
      ))}
      <View style={styles.card}>
        <Text style={styles.label}>Add a type</Text>
        <View style={styles.row}>
          <TextInput
            style={[styles.input, { flex: 1 }]}
            value={newName}
            onChangeText={setNewName}
            maxLength={40}
            placeholder="Name, like Hamper"
            placeholderTextColor={Colors.textLight}
            accessibilityLabel="Name of the new type"
          />
          <TextInput
            style={[styles.input, { width: 96, marginLeft: Spacing.sm }]}
            value={newPrefix}
            onChangeText={(t) => setNewPrefix(t.toUpperCase())}
            maxLength={4}
            autoCapitalize="characters"
            placeholder="Letters"
            placeholderTextColor={Colors.textLight}
            accessibilityLabel="Code letters of the new type"
          />
        </View>
        {newError ? <Text style={styles.error} accessibilityLiveRegion="polite">{newError}</Text> : null}
        <Button title={newBusy ? 'Adding…' : 'Add type'} onPress={addType} disabled={newBusy || !newName.trim() || !newPrefix.trim()} style={{ marginTop: Spacing.sm }} />
      </View>

      {/* Tags */}
      <Text style={styles.section}>Tags</Text>
      {tagError ? <Text style={styles.error} accessibilityLiveRegion="polite">{tagError}</Text> : null}
      {TAG_GROUP_ORDER.map((group) => {
        const list = tags.filter((t) => t.tag_group === group);
        return (
          <View key={group} style={styles.card}>
            <Text style={styles.groupTitle}>{TAG_GROUP_LABELS[group]}</Text>
            {list.length === 0 ? <Text style={styles.hint}>No tags yet.</Text> : null}
            {list.map((t) => (
              <TagRow key={`${t.id}-${t.name}`} tag={t} onRename={renameTag} onDelete={deleteTag} />
            ))}
            <AddTag group={group} onAdd={addTag} />
          </View>
        );
      })}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: Colors.background },
  content: { padding: Spacing.md, paddingBottom: Spacing.xxl, width: '100%', maxWidth: 800, alignSelf: 'center' },
  center: { flex: 1, justifyContent: 'center', alignItems: 'center', padding: Spacing.lg, backgroundColor: Colors.background },
  muted: { fontSize: FontSize.md, color: Colors.textSecondary, textAlign: 'center' },
  section: { fontSize: FontSize.lg, fontWeight: '700', color: Colors.text, marginTop: Spacing.lg, marginBottom: Spacing.xs },
  groupTitle: { fontSize: FontSize.md, fontWeight: '700', color: Colors.text, marginBottom: Spacing.xs },
  hint: { fontSize: FontSize.sm, color: Colors.textSecondary, marginBottom: Spacing.sm },
  label: { fontSize: FontSize.sm, fontWeight: '600', color: Colors.text, marginBottom: Spacing.xs },
  row: { flexDirection: 'row', alignItems: 'flex-end' },
  card: {
    backgroundColor: Colors.surface, borderRadius: BorderRadius.md, padding: Spacing.md,
    marginBottom: Spacing.sm, borderWidth: 1, borderColor: Colors.border,
  },
  input: {
    backgroundColor: Colors.surface, borderRadius: BorderRadius.sm, borderWidth: 1, borderColor: Colors.border,
    paddingHorizontal: Spacing.md, minHeight: 48, fontSize: FontSize.md, color: Colors.text,
  },
  inputDisabled: { backgroundColor: Colors.surfaceAlt, opacity: 0.6 },
  arrows: { flexDirection: 'row', marginLeft: Spacing.xs },
  iconBtn: { ...TouchTarget, justifyContent: 'center', alignItems: 'center' },
  tagRow: { paddingVertical: Spacing.xs },
  tagLine: { flexDirection: 'row', alignItems: 'center' },
  tagName: { flex: 1, fontSize: FontSize.md, color: Colors.text },
  tagCount: { fontSize: FontSize.sm, color: Colors.textSecondary, marginRight: Spacing.xs },
  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: Spacing.sm },
  chip: {
    minHeight: 48, paddingHorizontal: Spacing.lg, justifyContent: 'center', borderRadius: BorderRadius.md,
    borderWidth: 1, borderColor: Colors.border, backgroundColor: Colors.surface,
  },
  chipOn: { backgroundColor: Colors.primary, borderColor: Colors.primary },
  chipText: { fontSize: FontSize.md, color: Colors.text, fontWeight: '600' },
  chipTextOn: { color: '#FFFFFF' },
  tickRow: { flexDirection: 'row', alignItems: 'center', gap: Spacing.sm, minHeight: 48 },
  tickLabel: { flex: 1, fontSize: FontSize.md, color: Colors.text },
  switchRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', minHeight: 56 },
  switchLabel: { flex: 1, fontSize: FontSize.md, color: Colors.text, marginRight: Spacing.md },
  wmPreview: { width: '100%', height: 260, marginTop: Spacing.sm, borderRadius: BorderRadius.md, backgroundColor: Colors.surfaceAlt },
  error: { fontSize: FontSize.sm, color: Colors.danger, marginTop: Spacing.sm },
  okText: { fontSize: FontSize.sm, color: Colors.success, marginTop: Spacing.sm, fontWeight: '600' },
  backupOk: { fontSize: FontSize.md, color: Colors.textSecondary },
  backupBad: { fontSize: FontSize.md, color: Colors.danger, fontWeight: '600' },
});

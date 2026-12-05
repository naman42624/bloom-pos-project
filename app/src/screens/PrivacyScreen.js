// Public privacy page (/privacy). No login, no API call, no cookies. App.js
// renders this before AuthProvider mounts. Section views carry nativeID so
// /privacy#delete (the Play account-deletion link) can scroll to its section.
import React, { useEffect } from 'react';
import { View, Text, StyleSheet, ScrollView, Linking, Platform } from 'react-native';
import { PRIVACY_POLICY } from '../content/privacyPolicy';
import { Colors, Spacing, FontSize } from '../constants/theme';

const TITLE = 'Privacy — Flower point POS';

// Turns the email address inside a paragraph into a mailto link.
function renderText(text, email) {
  const i = text.indexOf(email);
  if (i < 0) return text;
  return [
    text.slice(0, i),
    <Text key="mail" style={styles.link} accessibilityRole="link" onPress={() => Linking.openURL(`mailto:${email}`)}>{email}</Text>,
    text.slice(i + email.length),
  ];
}

export default function PrivacyScreen() {
  const P = PRIVACY_POLICY;

  useEffect(() => {
    if (Platform.OS !== 'web' || typeof document === 'undefined') return;
    document.title = TITLE;
    const hash = (window.location.hash || '').replace(/^#/, '');
    if (!hash) return;
    // Wait a tick so the sections are in the page, then scroll to the one named.
    const t = setTimeout(() => {
      const el = document.getElementById(decodeURIComponent(hash));
      if (el && el.scrollIntoView) el.scrollIntoView();
    }, 50);
    return () => clearTimeout(t);
  }, []);

  return (
    <ScrollView style={styles.page} contentContainerStyle={styles.content}>
      <View style={styles.column}>
        <Text style={styles.title} accessibilityRole="header">{P.title}</Text>
        <Text style={styles.sub}>Flower point POS, by {P.publisher}</Text>
        <Text style={styles.sub}>Last updated: {P.updated}</Text>
        {P.sections.map((s) => (
          <View key={s.id} nativeID={s.id} style={styles.section}>
            <Text style={styles.heading} accessibilityRole="header">{s.heading}</Text>
            {s.paragraphs.map((p, i) => (
              <Text key={i} style={styles.para}>{renderText(p, P.contactEmail)}</Text>
            ))}
            {(s.bullets || []).map((b, i) => (
              <View key={i} style={styles.bulletRow}>
                <Text style={styles.dot}>{'•'}</Text>
                <Text style={[styles.para, styles.bulletText]}>{renderText(b, P.contactEmail)}</Text>
              </View>
            ))}
            {(s.afterParagraphs || []).map((p, i) => (
              <Text key={`a${i}`} style={styles.para}>{renderText(p, P.contactEmail)}</Text>
            ))}
          </View>
        ))}
      </View>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  page: { flex: 1, backgroundColor: Colors.background },
  content: { alignItems: 'center', padding: Spacing.md, paddingBottom: Spacing.xl },
  column: { width: '100%', maxWidth: 720 },
  title: { fontSize: FontSize.xl, fontWeight: '700', color: Colors.text, marginTop: Spacing.md },
  sub: { fontSize: FontSize.sm, color: Colors.textSecondary, marginTop: 4 },
  section: { marginTop: Spacing.lg },
  heading: { fontSize: FontSize.lg, fontWeight: '700', color: Colors.text, marginBottom: Spacing.sm },
  para: { fontSize: FontSize.md, lineHeight: 24, color: Colors.text, marginBottom: Spacing.sm, flexShrink: 1 },
  bulletRow: { flexDirection: 'row', paddingLeft: Spacing.sm },
  dot: { fontSize: FontSize.md, lineHeight: 24, color: Colors.text, width: 18 },
  bulletText: { flex: 1 },
  link: { color: Colors.primaryDark, textDecorationLine: 'underline' },
});

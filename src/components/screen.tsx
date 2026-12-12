import type { ReactNode } from 'react';
import { ScrollView, StyleSheet, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { BottomTabInset, MaxContentWidth, Radius, Spacing } from '@/constants/theme';
import { dismissSyncNotice, syncStatus } from '@/books/sync';
import { business, useBooksVersion } from '@/data/live';
import { useTheme } from '@/hooks/use-theme';

import { Txt } from './txt';
import { BrandMark } from './ui';

/** Tab screen shell: brand bar, large title, scrolling content column. */
export function Screen({ title, action, children }: { title: string; action?: ReactNode; children: ReactNode }) {
  const t = useTheme();
  const insets = useSafeAreaInsets();
  useBooksVersion();
  return (
    <ScrollView
      style={{ backgroundColor: t.background }}
      contentInsetAdjustmentBehavior="never"
      contentContainerStyle={[
        styles.content,
        { paddingTop: insets.top + Spacing.two, paddingBottom: insets.bottom + BottomTabInset + Spacing.five },
      ]}>
      <View style={styles.column}>
        <View style={styles.brandBar}>
          <BrandMark size={28} />
          <View style={{ flex: 1 }}>
            <Txt variant="bodyStrong" numberOfLines={1}>
              AccounTax<Txt variant="bodyStrong" style={{ color: t.accent }}> Hero</Txt>
            </Txt>
            <Txt variant="caption" numberOfLines={1}>
              {business().name}
            </Txt>
          </View>
        </View>
        <View style={styles.titleRow}>
          <Txt variant="title" accessibilityRole="header">
            {title}
          </Txt>
          {action}
        </View>
        <SyncNotice />
        {children}
      </View>
    </ScrollView>
  );
}

/** A save the server refused, or one held back by a closed period: said once, until dismissed. */
function SyncNotice() {
  const t = useTheme();
  const { pushError, lockedNotice } = syncStatus();
  const message = pushError ?? lockedNotice;
  if (!message) return null;
  return (
    <View accessibilityRole="alert" style={[styles.notice, { borderColor: t.negative, backgroundColor: t.surface }]}>
      <Txt variant="body" style={{ flex: 1 }}>
        {message}
      </Txt>
      <Txt variant="bodyStrong" style={{ color: t.negative }} onPress={dismissSyncNotice} accessibilityRole="button">
        OK
      </Txt>
    </View>
  );
}

/** Scroll container for pushed/modal screens that already have a native header. */
export function Sheet({ children }: { children: ReactNode }) {
  const t = useTheme();
  const insets = useSafeAreaInsets();
  return (
    <ScrollView
      style={{ backgroundColor: t.background }}
      contentInsetAdjustmentBehavior="automatic"
      keyboardShouldPersistTaps="handled"
      automaticallyAdjustKeyboardInsets
      contentContainerStyle={[styles.content, { paddingTop: Spacing.three, paddingBottom: insets.bottom + Spacing.five }]}>
      <View style={styles.column}>{children}</View>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  content: { paddingHorizontal: Spacing.three, alignItems: 'center' },
  column: { width: '100%', maxWidth: MaxContentWidth, gap: Spacing.three },
  brandBar: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  titleRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginTop: Spacing.two },
  notice: { flexDirection: 'row', alignItems: 'flex-start', gap: Spacing.three, padding: Spacing.three, borderWidth: 1, borderRadius: Radius.md },
});

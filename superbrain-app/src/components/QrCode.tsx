import React, { useMemo } from 'react';
import { View, StyleSheet } from 'react-native';
import { generateQr } from '../services/qr';

interface QrCodeProps {
  value: string;
  size?: number;
  backgroundColor?: string;
  color?: string;
  accessibilityLabel?: string;
}

interface DarkRun {
  start: number;
  len: number;
}

/**
 * Draws a QR code using plain React Native Views (no SVG or native dependency).
 * Consecutive dark modules in each row are merged into a single View for speed.
 */
const QrCode: React.FC<QrCodeProps> = ({
  value,
  size = 216,
  backgroundColor = '#ffffff',
  color = '#000000',
  accessibilityLabel = 'Invite QR code',
}) => {
  const quietZone = 4;

  const qr = useMemo(() => {
    try {
      return generateQr(value);
    } catch {
      return null;
    }
  }, [value]);

  const rows = useMemo(() => {
    if (!qr) return [];
    const out: DarkRun[][] = [];
    for (let r = 0; r < qr.size; r++) {
      const runs: DarkRun[] = [];
      let c = 0;
      while (c < qr.size) {
        if (qr.modules[r][c]) {
          const start = c;
          while (c < qr.size && qr.modules[r][c]) c++;
          runs.push({ start, len: c - start });
        } else {
          c++;
        }
      }
      out.push(runs);
    }
    return out;
  }, [qr]);

  if (!qr) {
    return null;
  }

  const totalModules = qr.size + quietZone * 2;
  // Floor to crisp integer pixel size so there are no hairline gaps between modules.
  const modulePx = Math.max(2, Math.floor(size / totalModules));
  const innerSize = qr.size * modulePx;
  const paddingPx = quietZone * modulePx;
  const outerSize = innerSize + paddingPx * 2;

  return (
    <View
      accessible
      accessibilityRole="image"
      accessibilityLabel={accessibilityLabel}
      style={[
        styles.container,
        {
          width: outerSize,
          height: outerSize,
          padding: paddingPx,
          backgroundColor,
        },
      ]}
    >
      <View style={{ width: innerSize, height: innerSize, position: 'relative' }}>
        {rows.map((runs, r) =>
          runs.map(run => (
            <View
              key={`${r}-${run.start}`}
              style={{
                position: 'absolute',
                top: r * modulePx,
                left: run.start * modulePx,
                width: run.len * modulePx,
                height: modulePx,
                backgroundColor: color,
              }}
            />
          )),
        )}
      </View>
    </View>
  );
};

const styles = StyleSheet.create({
  container: {
    borderRadius: 12,
    alignItems: 'center',
    justifyContent: 'center',
  },
});

export default QrCode;

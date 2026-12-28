import React, { useState, useEffect } from 'react';
import { View, Text, Image, StyleSheet } from 'react-native';
import { colors } from '../theme/colors';
import { getInitials } from '../services/groupFormat';

interface GroupAvatarProps {
  name: string;
  photoUrl?: string | null;
  size?: number;
  backgroundColor?: string;
}

const GroupAvatar: React.FC<GroupAvatarProps> = ({
  name,
  photoUrl,
  size = 44,
  backgroundColor = `${colors.primary}28`,
}) => {
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    setFailed(false);
  }, [photoUrl]);

  const radius = size / 2;
  const fontSize = Math.max(12, Math.round(size * 0.36));

  if (photoUrl && !failed) {
    return (
      <Image
        source={{ uri: photoUrl }}
        style={{
          width: size,
          height: size,
          borderRadius: radius,
          backgroundColor: colors.backgroundTertiary,
        }}
        onError={() => setFailed(true)}
        accessibilityLabel={`${name} photo`}
      />
    );
  }

  return (
    <View
      style={[
        styles.fallback,
        {
          width: size,
          height: size,
          borderRadius: radius,
          backgroundColor,
        },
      ]}
      accessibilityLabel={name}
    >
      <Text style={[styles.initials, { fontSize }]}>{getInitials(name)}</Text>
    </View>
  );
};

const styles = StyleSheet.create({
  fallback: {
    justifyContent: 'center',
    alignItems: 'center',
    borderWidth: 1,
    borderColor: `${colors.primary}40`,
  },
  initials: {
    color: colors.primaryLight,
    fontWeight: '700',
  },
});

export default GroupAvatar;

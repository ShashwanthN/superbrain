import React, { useState, useEffect, useRef } from 'react';
import {
  View,
  Text,
  StyleSheet,
  ScrollView,
  TextInput,
  TouchableOpacity,
  ActivityIndicator,
  KeyboardAvoidingView,
  Platform,
  StatusBar,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import * as Haptics from 'expo-haptics';
import { NativeStackScreenProps } from '@react-navigation/native-stack';
import { RootStackParamList } from '../../App';
import { colors } from '../theme/colors';
import hubsService, { normalizeHubOrigin } from '../services/hubs';
import { HubInfo, isHubApiError } from '../services/hubTypes';
import { formatHubError } from '../services/hubFormat';
import { isValidEmail } from '../services/hubAddress';
import CustomToast from '../components/CustomToast';

type Props = NativeStackScreenProps<RootStackParamList, 'AddHub'>;

type Step = 'address' | 'email' | 'code';

const CODE_LENGTH = 6;
const DEFAULT_RESEND_SECONDS = 30;

const AddHubScreen = ({ navigation, route }: Props) => {
  const prefillOrigin = route.params?.prefillOrigin;
  const inviteCode = route.params?.inviteCode;
  const returnToInvite = route.params?.returnToInvite ?? false;

  const [step, setStep] = useState<Step>('address');
  const [addressInput, setAddressInput] = useState(prefillOrigin ?? '');
  const [hubOrigin, setHubOrigin] = useState('');
  const [hubInfo, setHubInfo] = useState<HubInfo | null>(null);
  const [checkingHub, setCheckingHub] = useState(false);

  const [email, setEmail] = useState('');
  const [sendingCode, setSendingCode] = useState(false);

  const [code, setCode] = useState('');
  const [verifying, setVerifying] = useState(false);
  const [codeError, setCodeError] = useState<string | null>(null);
  const [resendWait, setResendWait] = useState(0);

  const [inlineError, setInlineError] = useState<string | null>(null);
  const [toast, setToast] = useState({
    visible: false,
    message: '',
    type: 'info' as 'success' | 'error' | 'warning' | 'info',
  });

  const codeInputRef = useRef<TextInput>(null);
  const busyRef = useRef(false);
  const codeRequestId = useRef('');

  // If opened from an invite link, check the hub immediately so the user sees its name.
  useEffect(() => {
    if (prefillOrigin) {
      checkHubAddress(prefillOrigin);
    }
  }, [prefillOrigin]);

  useEffect(() => {
    if (resendWait <= 0) return;
    const timer = setInterval(() => {
      setResendWait(prev => (prev > 1 ? prev - 1 : 0));
    }, 1000);
    return () => clearInterval(timer);
  }, [resendWait]);

  const showToast = (message: string, type: 'success' | 'error' | 'warning' | 'info') => {
    setToast({ visible: true, message, type });
  };

  const checkHubAddress = async (raw: string) => {
    if (busyRef.current) return;
    setInlineError(null);
    const normalized = normalizeHubOrigin(raw);
    if ('error' in normalized) {
      setInlineError(normalized.error);
      return;
    }
    busyRef.current = true;
    setCheckingHub(true);
    try {
      const result = await hubsService.checkHub(normalized.origin);
      setHubOrigin(result.origin);
      setHubInfo(result.info);
      setStep('email');
      Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
    } catch (err) {
      setInlineError(formatHubError(err, 'Could not connect to this hub.'));
    } finally {
      setCheckingHub(false);
      busyRef.current = false;
    }
  };

  const handleSendCode = async (isResend = false) => {
    if (busyRef.current) return;
    setInlineError(null);
    setCodeError(null);

    const trimmedEmail = email.trim();
    if (!isValidEmail(trimmedEmail)) {
      setInlineError('Enter a valid email address.');
      return;
    }
    if (isResend && resendWait > 0) return;

    busyRef.current = true;
    setSendingCode(true);
    try {
      const client = hubsService.getClient(hubOrigin);
      codeRequestId.current = await client.requestLoginCode(trimmedEmail, inviteCode);
      setResendWait(DEFAULT_RESEND_SECONDS);
      setCode('');
      setStep('code');
      showToast(
        isResend ? 'If eligible, a new code was sent.' : 'Check your email for a 6-digit code.',
        'info',
      );
      setTimeout(() => codeInputRef.current?.focus(), 200);
    } catch (err) {
      if (isHubApiError(err) && err.code === 'slow_down' && err.retryAfter) {
        setResendWait(err.retryAfter);
      }
      const msg = formatHubError(err, 'Could not request a sign-in code.');
      if (step === 'code') {
        setCodeError(msg);
      } else {
        setInlineError(msg);
      }
    } finally {
      setSendingCode(false);
      busyRef.current = false;
    }
  };

  const handleCodeChange = (text: string) => {
    const digits = text.replace(/\D/g, '').slice(0, CODE_LENGTH);
    setCode(digits);
    if (codeError) setCodeError(null);
  };

  const handleVerify = async () => {
    if (busyRef.current) return;
    if (!hubInfo) return;
    setCodeError(null);

    if (code.length !== CODE_LENGTH) {
      setCodeError('Enter all 6 digits from your email.');
      return;
    }

    busyRef.current = true;
    setVerifying(true);
    try {
      const client = hubsService.getClient(hubOrigin);
      const result = await client.verifyLoginCode(
        email.trim(),
        codeRequestId.current,
        code,
        hubsService.getDeviceName(),
        inviteCode,
      );
      await hubsService.saveAuthenticatedHub(hubOrigin, hubInfo, result.key, result.user);
      Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);

      // Refresh cached groups/requests quietly in the background
      hubsService.refreshHubGroups(hubOrigin).catch(() => {});
      hubsService.refreshAllRequests().catch(() => {});

      if (returnToInvite && inviteCode) {
        navigation.replace('InviteJoin', {
          hubOrigin,
          code: inviteCode,
        });
      } else {
        navigation.replace('HubProfile', { hubOrigin });
      }
    } catch (err) {
      Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error);
      if (isHubApiError(err) && err.code === 'code_invalid') {
        setCodeError('That code didn’t match or has expired. Try again or request a new code.');
      } else {
        setCodeError(formatHubError(err, 'Could not verify that code.'));
      }
    } finally {
      setVerifying(false);
      busyRef.current = false;
    }
  };

  const handleBack = () => {
    setInlineError(null);
    setCodeError(null);
    if (step === 'code') {
      setStep('email');
      return;
    }
    if (step === 'email' && !prefillOrigin) {
      setStep('address');
      return;
    }
    navigation.goBack();
  };

  return (
    <KeyboardAvoidingView
      style={styles.container}
      behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
    >
      <StatusBar barStyle="light-content" backgroundColor={colors.background} />
      <ScrollView
        contentContainerStyle={styles.content}
        keyboardShouldPersistTaps="handled"
      >
        <View style={styles.header}>
          <TouchableOpacity
            onPress={handleBack}
            style={styles.backButton}
            accessibilityRole="button"
            accessibilityLabel="Go back"
          >
            <Ionicons name="chevron-back" size={24} color={colors.text} />
          </TouchableOpacity>
          <Text style={styles.headerTitle}>
            {step === 'address' ? 'Add a hub' : step === 'email' ? 'Sign in' : 'Enter code'}
          </Text>
        </View>

        {inviteCode && (
          <View style={styles.inviteBanner}>
            <Ionicons name="mail-open-outline" size={18} color={colors.primaryLight} />
            <Text style={styles.inviteBannerText}>
              Signing in with an invite. You’ll confirm joining the group on the next step.
            </Text>
          </View>
        )}

        {step === 'address' && (
          <View style={styles.card}>
            <Text style={styles.cardTitle}>Hub address</Text>
            <Text style={styles.cardDescription}>
              Groups live on a hub. Enter the address of the hub you want to use — you can add more than one.
            </Text>

            <Text style={styles.inputLabel}>Address</Text>
            <TextInput
              style={styles.input}
              value={addressInput}
              onChangeText={text => {
                setAddressInput(text);
                if (inlineError) setInlineError(null);
              }}
              placeholder="hub.example.com"
              placeholderTextColor={colors.textMuted}
              autoCapitalize="none"
              autoCorrect={false}
              keyboardType="url"
              returnKeyType="go"
              onSubmitEditing={() => checkHubAddress(addressInput)}
              editable={!checkingHub}
            />
            <Text style={styles.hint}>
              HTTPS is required for public hubs. Local addresses (localhost, .local, private IPs) may use HTTP.
            </Text>

            {inlineError && (
              <View style={styles.errorBox}>
                <Ionicons name="alert-circle" size={18} color={colors.error} />
                <Text style={styles.errorText}>{inlineError}</Text>
              </View>
            )}

            <TouchableOpacity
              style={[styles.primaryButton, checkingHub && styles.buttonDisabled]}
              onPress={() => checkHubAddress(addressInput)}
              disabled={checkingHub}
              accessibilityRole="button"
              accessibilityLabel="Continue"
            >
              {checkingHub ? (
                <ActivityIndicator color="#fff" />
              ) : (
                <Text style={styles.primaryButtonText}>Continue</Text>
              )}
            </TouchableOpacity>

            <TouchableOpacity
              style={styles.secondaryLink}
              onPress={() => navigation.navigate('InviteJoin', {})}
              accessibilityRole="button"
            >
              <Ionicons name="link-outline" size={16} color={colors.primaryLight} />
              <Text style={styles.secondaryLinkText}>Have an invite link?</Text>
            </TouchableOpacity>
          </View>
        )}

        {step === 'email' && hubInfo && (
          <View style={styles.card}>
            <View style={styles.hubSummary}>
              <View style={styles.hubIcon}>
                <Ionicons name="globe-outline" size={22} color={colors.primaryLight} />
              </View>
              <View style={styles.hubSummaryText}>
                <Text style={styles.hubName}>{hubInfo.name}</Text>
                <Text style={styles.hubOrigin}>{hubOrigin}</Text>
              </View>
              <View
                style={[
                  styles.signupBadge,
                  hubInfo.signup === 'closed' ? styles.signupClosed : styles.signupOpen,
                ]}
              >
                <Text
                  style={[
                    styles.signupBadgeText,
                    hubInfo.signup === 'closed'
                      ? styles.signupClosedText
                      : styles.signupOpenText,
                  ]}
                >
                  {hubInfo.signup === 'closed' ? 'Invite only' : 'Open'}
                </Text>
              </View>
            </View>

            {hubInfo.signup === 'closed' && (
              <View style={styles.callout}>
                <Ionicons name="information-circle-outline" size={20} color={colors.warning} />
                <Text style={styles.calloutText}>
                  Sign-up on this hub is closed. New accounts need an invite link or an allowed email address. The reply is always the same, so if your address isn’t eligible no email will arrive.
                </Text>
              </View>
            )}

            <Text style={styles.inputLabel}>Email address</Text>
            <TextInput
              style={styles.input}
              value={email}
              onChangeText={text => {
                setEmail(text);
                if (inlineError) setInlineError(null);
              }}
              placeholder="you@example.com"
              placeholderTextColor={colors.textMuted}
              autoCapitalize="none"
              autoCorrect={false}
              autoComplete="email"
              textContentType="emailAddress"
              keyboardType="email-address"
              returnKeyType="send"
              onSubmitEditing={() => handleSendCode(false)}
              editable={!sendingCode}
            />

            {inlineError && (
              <View style={styles.errorBox}>
                <Ionicons name="alert-circle" size={18} color={colors.error} />
                <Text style={styles.errorText}>{inlineError}</Text>
              </View>
            )}

            <TouchableOpacity
              style={[styles.primaryButton, sendingCode && styles.buttonDisabled]}
              onPress={() => handleSendCode(false)}
              disabled={sendingCode}
              accessibilityRole="button"
              accessibilityLabel="Send sign-in code"
            >
              {sendingCode ? (
                <ActivityIndicator color="#fff" />
              ) : (
                <Text style={styles.primaryButtonText}>Send 6-digit code</Text>
              )}
            </TouchableOpacity>
          </View>
        )}

        {step === 'code' && hubInfo && (
          <View style={styles.card}>
            <Text style={styles.cardTitle}>Check your email</Text>
            <Text style={styles.cardDescription}>
              We sent a 6-digit code to <Text style={styles.bold}>{email.trim()}</Text> for{' '}
              <Text style={styles.bold}>{hubInfo.name}</Text>.
            </Text>

            {hubInfo.signup === 'closed' && !inviteCode && (
              <View style={styles.callout}>
                <Ionicons name="information-circle-outline" size={18} color={colors.warning} />
                <Text style={styles.calloutText}>
                  If you’re new to this hub and don’t have an invite or allowed email, no email will be sent.
                </Text>
              </View>
            )}

            <Text style={styles.inputLabel}>6-digit code</Text>
            <TouchableOpacity
              activeOpacity={1}
              onPress={() => codeInputRef.current?.focus()}
              style={styles.codeBoxesRow}
              accessibilityLabel="Enter 6-digit sign-in code"
            >
              {Array.from({ length: CODE_LENGTH }).map((_, i) => {
                const digit = code[i] || '';
                const isFocused = code.length === i || (code.length === CODE_LENGTH && i === CODE_LENGTH - 1);
                return (
                  <View
                    key={i}
                    style={[
                      styles.codeBox,
                      isFocused && styles.codeBoxActive,
                      codeError && styles.codeBoxError,
                    ]}
                  >
                    <Text style={styles.codeBoxText}>{digit}</Text>
                  </View>
                );
              })}
            </TouchableOpacity>

            <TextInput
              ref={codeInputRef}
              style={styles.hiddenCodeInput}
              value={code}
              onChangeText={handleCodeChange}
              keyboardType="number-pad"
              textContentType="oneTimeCode"
              autoComplete="sms-otp"
              maxLength={CODE_LENGTH}
              editable={!verifying}
              returnKeyType="done"
              onSubmitEditing={handleVerify}
              accessibilityLabel="6-digit sign-in code input"
            />

            <Text style={styles.hint}>
              Paste a 6-digit code or use autofill. Codes expire after 10 minutes.
            </Text>

            {codeError && (
              <View style={styles.errorBox}>
                <Ionicons name="alert-circle" size={18} color={colors.error} />
                <Text style={styles.errorText}>{codeError}</Text>
              </View>
            )}

            <TouchableOpacity
              style={[
                styles.primaryButton,
                (verifying || code.length !== CODE_LENGTH) && styles.buttonDisabled,
              ]}
              onPress={handleVerify}
              disabled={verifying || code.length !== CODE_LENGTH}
              accessibilityRole="button"
              accessibilityLabel="Verify code and sign in"
            >
              {verifying ? (
                <ActivityIndicator color="#fff" />
              ) : (
                <Text style={styles.primaryButtonText}>Verify & sign in</Text>
              )}
            </TouchableOpacity>

            <TouchableOpacity
              style={[styles.resendButton, (resendWait > 0 || sendingCode) && styles.resendDisabled]}
              onPress={() => handleSendCode(true)}
              disabled={resendWait > 0 || sendingCode}
              accessibilityRole="button"
            >
              <Text style={styles.resendText}>
                {sendingCode
                  ? 'Sending…'
                  : resendWait > 0
                    ? `Resend code in ${resendWait}s`
                    : 'Resend code'}
              </Text>
            </TouchableOpacity>
          </View>
        )}
      </ScrollView>

      <CustomToast
        visible={toast.visible}
        message={toast.message}
        type={toast.type}
        onHide={() => setToast(prev => ({ ...prev, visible: false }))}
      />
    </KeyboardAvoidingView>
  );
};

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: colors.background,
  },
  content: {
    paddingHorizontal: 20,
    paddingBottom: 48,
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingTop: 60,
    paddingBottom: 20,
  },
  backButton: {
    padding: 8,
    marginRight: 8,
    marginLeft: -8,
  },
  headerTitle: {
    fontSize: 28,
    fontWeight: '700',
    color: colors.text,
  },
  inviteBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    backgroundColor: `${colors.primary}1A`,
    borderColor: `${colors.primary}45`,
    borderWidth: 1,
    borderRadius: 12,
    padding: 12,
    marginBottom: 16,
  },
  inviteBannerText: {
    flex: 1,
    color: colors.textSecondary,
    fontSize: 13,
    lineHeight: 18,
  },
  card: {
    backgroundColor: colors.backgroundCard,
    borderRadius: 16,
    borderWidth: 1,
    borderColor: colors.border,
    padding: 20,
  },
  cardTitle: {
    fontSize: 19,
    fontWeight: '700',
    color: colors.text,
    marginBottom: 6,
  },
  cardDescription: {
    fontSize: 14,
    color: colors.textSecondary,
    lineHeight: 20,
    marginBottom: 18,
  },
  bold: {
    color: colors.text,
    fontWeight: '600',
  },
  hubSummary: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: colors.background,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: colors.border,
    padding: 12,
    marginBottom: 16,
    gap: 12,
  },
  hubIcon: {
    width: 40,
    height: 40,
    borderRadius: 10,
    backgroundColor: `${colors.primary}20`,
    alignItems: 'center',
    justifyContent: 'center',
  },
  hubSummaryText: {
    flex: 1,
  },
  hubName: {
    fontSize: 16,
    fontWeight: '700',
    color: colors.text,
  },
  hubOrigin: {
    fontSize: 12,
    color: colors.textMuted,
    marginTop: 2,
  },
  signupBadge: {
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 6,
  },
  signupClosed: {
    backgroundColor: `${colors.warning}25`,
  },
  signupOpen: {
    backgroundColor: `${colors.success}25`,
  },
  signupBadgeText: {
    fontSize: 11,
    fontWeight: '600',
  },
  signupClosedText: {
    color: colors.warning,
  },
  signupOpenText: {
    color: colors.success,
  },
  callout: {
    flexDirection: 'row',
    gap: 10,
    backgroundColor: `${colors.warning}16`,
    borderColor: `${colors.warning}40`,
    borderWidth: 1,
    borderRadius: 12,
    padding: 12,
    marginBottom: 16,
    alignItems: 'flex-start',
  },
  calloutText: {
    flex: 1,
    fontSize: 13,
    lineHeight: 19,
    color: colors.textSecondary,
  },
  inputLabel: {
    fontSize: 13,
    fontWeight: '600',
    color: colors.textSecondary,
    marginBottom: 8,
  },
  input: {
    backgroundColor: colors.background,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: 10,
    paddingHorizontal: 14,
    paddingVertical: 13,
    fontSize: 16,
    color: colors.text,
    marginBottom: 8,
  },
  hint: {
    fontSize: 12,
    color: colors.textMuted,
    lineHeight: 17,
    marginBottom: 16,
  },
  errorBox: {
    flexDirection: 'row',
    gap: 8,
    alignItems: 'center',
    backgroundColor: `${colors.error}18`,
    borderColor: `${colors.error}45`,
    borderWidth: 1,
    borderRadius: 10,
    padding: 10,
    marginBottom: 14,
  },
  errorText: {
    flex: 1,
    fontSize: 13,
    color: '#fca5a5',
    lineHeight: 18,
  },
  primaryButton: {
    backgroundColor: colors.primary,
    paddingVertical: 14,
    borderRadius: 12,
    alignItems: 'center',
    justifyContent: 'center',
    minHeight: 48,
  },
  buttonDisabled: {
    opacity: 0.6,
  },
  primaryButtonText: {
    color: '#fff',
    fontSize: 16,
    fontWeight: '600',
  },
  secondaryLink: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    marginTop: 16,
    paddingVertical: 8,
  },
  secondaryLinkText: {
    color: colors.primaryLight,
    fontSize: 14,
    fontWeight: '600',
  },
  codeBoxesRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    marginBottom: 8,
    gap: 8,
  },
  codeBox: {
    flex: 1,
    height: 54,
    backgroundColor: colors.background,
    borderRadius: 10,
    borderWidth: 1.5,
    borderColor: colors.border,
    alignItems: 'center',
    justifyContent: 'center',
  },
  codeBoxActive: {
    borderColor: colors.primary,
  },
  codeBoxError: {
    borderColor: colors.error,
  },
  codeBoxText: {
    fontSize: 22,
    fontWeight: '700',
    color: colors.text,
  },
  hiddenCodeInput: {
    position: 'absolute',
    opacity: 0.01,
    height: 1,
    width: 1,
  },
  resendButton: {
    marginTop: 16,
    paddingVertical: 10,
    alignItems: 'center',
  },
  resendDisabled: {
    opacity: 0.55,
  },
  resendText: {
    color: colors.primaryLight,
    fontSize: 14,
    fontWeight: '600',
  },
});

export default AddHubScreen;

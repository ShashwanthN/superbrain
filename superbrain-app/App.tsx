import React, { useEffect, useState } from 'react';
import { StatusBar } from 'expo-status-bar';
import { NavigationContainer } from '@react-navigation/native';
import { createNativeStackNavigator } from '@react-navigation/native-stack';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import * as Linking from 'expo-linking';
import { Platform, Alert } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';

// Screens
import SplashScreen from './src/screens/SplashScreen';
import HomeScreen from './src/screens/HomeScreen';
import LibraryScreen from './src/screens/LibraryScreen';
import SettingsScreen from './src/screens/SettingsScreen';
import PostDetailScreen from './src/screens/PostDetailScreen';
import CollectionDetailScreen from './src/screens/CollectionDetailScreen';
import ShareHandlerScreen from './src/screens/ShareHandlerScreen';
import FailedAnalysisScreen from './src/screens/FailedAnalysisScreen';
import RetryQueueScreen from './src/screens/RetryQueueScreen';
import AIProviderScreen from './src/screens/AIProviderScreen';
import InstagramScreen from './src/screens/InstagramScreen';
import DataImportExportScreen from './src/screens/DataImportExportScreen';
import QRScannerScreen from './src/screens/QRScannerScreen';
import AddHubScreen from './src/screens/AddHubScreen';
import HubProfileScreen from './src/screens/HubProfileScreen';
import GroupDetailScreen from './src/screens/GroupDetailScreen';
import AddPeopleScreen from './src/screens/AddPeopleScreen';
import GroupRequestsScreen from './src/screens/GroupRequestsScreen';
import InviteJoinScreen from './src/screens/InviteJoinScreen';

// API Service
import apiService from './src/services/api';
import { parseDeepLink, ParsedDeepLink } from './src/services/hubAddress';
import hubsService from './src/services/hubs';
import localDb from './src/services/localDb';
import outboxBridge from './src/services/outboxBridge';
import { noteOpenedBy } from './src/services/shareLink';
import * as Notifications from 'expo-notifications';
import { scheduleWatchLaterNotification, handleMarkAsWatched } from './src/services/notificationService';
import { Post, Collection } from './src/types';

export type RootStackParamList = {
  Splash: undefined;
  Home: undefined;
  Library: undefined;
  Settings: undefined;
  PostDetail: { post: Post };
  CollectionDetail: { collection: Collection };
  /** `share` differs each time, so sharing the same link again starts over. */
  ShareHandler: { url?: string; share?: number };
  FailedAnalysis: undefined;
  RetryQueue: undefined;
  AIProvider: undefined;
  Instagram: undefined;
  DataImportExport: undefined;
  QRScanner: undefined;
  AddHub: { prefillOrigin?: string; inviteCode?: string; returnToInvite?: boolean } | undefined;
  HubProfile: { hubOrigin: string };
  GroupDetail: { hubOrigin: string; groupId: string };
  AddPeople: { hubOrigin: string; groupId: string; groupName: string };
  GroupRequests: undefined;
  InviteJoin: { hubOrigin?: string; code?: string; rawLink?: string } | undefined;
};

const Stack = createNativeStackNavigator<RootStackParamList>();
const navigationRef = React.createRef<any>();

export default function App() {
  const [isReady, setIsReady] = useState(false);
  const [initialRoute, setInitialRoute] = useState<'Splash' | 'Home'>('Splash');
  const pendingDeepLinkRef = React.useRef<ParsedDeepLink | null>(null);

  const dispatchDeepLink = (parsed: ParsedDeepLink) => {
    if (!navigationRef.current) {
      pendingDeepLinkRef.current = parsed;
      return;
    }
    if (parsed.type === 'share') {
      navigationRef.current.navigate('ShareHandler', { url: parsed.url ?? undefined, share: Date.now() });
    } else if (parsed.type === 'invite') {
      navigationRef.current.navigate('InviteJoin', {
        hubOrigin: parsed.hubOrigin,
        code: parsed.code,
      });
    } else if (parsed.type === 'invite_invalid') {
      Alert.alert('Invalid invite link', parsed.reason);
    } else if (parsed.type === 'group_invalid') {
      Alert.alert('Invalid group link', parsed.reason);
    } else if (parsed.type === 'group') {
      (async () => {
        try {
          const signedIn = await hubsService.isSignedInTo(parsed.hubOrigin);
          if (!signedIn) {
            Alert.alert(
              'Not signed in',
              `You aren't signed in to ${parsed.hubOrigin}. Add that hub in Settings to open this group.`,
            );
            return;
          }
          const cached = await localDb.getHubGroup(parsed.hubOrigin, parsed.groupId);
          if (!cached) {
            // Check once with the hub in case the group was just joined
            try {
              const fresh = await hubsService.getClient(parsed.hubOrigin).getGroup(parsed.groupId);
              await localDb.upsertHubGroups(parsed.hubOrigin, [fresh]);
            } catch {
              Alert.alert(
                'Group unavailable',
                "You're not a member of this group, or it could not be reached.",
              );
              return;
            }
          }
          navigationRef.current?.navigate('GroupDetail', {
            hubOrigin: parsed.hubOrigin,
            groupId: parsed.groupId,
          });
        } catch {
          Alert.alert('Group unavailable', 'Could not open this group right now.');
        }
      })();
    } else if (parsed.type === 'requests') {
      (async () => {
        const hubs = await hubsService.loadHubs();
        if (hubs.length === 0) {
          Alert.alert(
            'No hub connected',
            'Add a hub in Settings to see group requests.',
          );
          return;
        }
        navigationRef.current?.navigate('GroupRequests');
      })();
    }
  };

  useEffect(() => {
    initializeApp();

    // Handle notification action buttons (e.g. "Mark as Watched")
    // Fires when app is in foreground or background
    const notifSub = Notifications.addNotificationResponseReceivedListener(async response => {
      const { actionIdentifier, notification } = response;
      const shortcode = notification.request.content.data?.shortcode as string | undefined;
      if (actionIdentifier === 'mark_watched' && shortcode) {
        await handleMarkAsWatched(shortcode);
      } else if (actionIdentifier === Notifications.DEFAULT_ACTION_IDENTIFIER) {
        // User tapped the notification itself — navigate to Home so they see the post
        if (shortcode) {
          setTimeout(async () => {
            try {
              const cachedJson = await AsyncStorage.getItem('@superbrain_posts_cache');
              let fullPost = null;
              if (cachedJson) {
                const posts = JSON.parse(cachedJson);
                fullPost = posts.find((p: any) => p.shortcode === shortcode);
              }
              if (fullPost && navigationRef.current) {
                navigationRef.current.navigate('PostDetail', { post: fullPost });
              } else if (navigationRef.current) {
                navigationRef.current.navigate('Home');
              }
            } catch (e) {
              if (navigationRef.current) navigationRef.current.navigate('Home');
            }
          }, 300);
        } else if (navigationRef.current) {
          navigationRef.current.navigate('Home');
        }
      }
    });
    
    // Listen for URL events (handles share intents and group invites with exact matching)
    const subscription = Linking.addEventListener('url', ({ url }) => {
      console.log('App.tsx - URL EVENT RECEIVED:', url);
      if (!url) return;
      const parsed = parseDeepLink(url);
      if (parsed.type !== 'other') {
        dispatchDeepLink(parsed);
      }
    });
    
    return () => {
      subscription.remove();
      notifSub.remove();
    };
  }, []);

  const initializeApp = async () => {
    try {
      // Check for share intent or group invite FIRST (exact matching)
      const url = await Linking.getInitialURL();
      console.log('App.tsx - Initial URL:', url);
      noteOpenedBy(url);
      
      if (url) {
        console.log('App.tsx - URL DETECTED:', url);
        const parsed = parseDeepLink(url);
        if (
          parsed.type === 'share' ||
          parsed.type === 'invite' ||
          parsed.type === 'invite_invalid' ||
          parsed.type === 'group' ||
          parsed.type === 'group_invalid' ||
          parsed.type === 'requests'
        ) {
          console.log('App.tsx - Deep link detected:', parsed.type);
          setInitialRoute('Home');
          pendingDeepLinkRef.current = parsed;
        }
      } else {
        console.log('App.tsx - NO URL DETECTED (getInitialURL returned null)');
      }
      
      // Initialize API service and hub registry in parallel
      await Promise.all([
        apiService.initialize(),
        hubsService.loadHubs(),
      ]);

      // Connect the native Android outbox (syncs server/hubs, migrates keys, hands over old queue)
      outboxBridge.initialize().catch(err => {
        console.warn('Outbox initialization error:', err);
      });

      // Handle notification tap when app was fully killed
      // addNotificationResponseReceivedListener doesn't fire in killed state,
      // so we check getLastNotificationResponseAsync on every cold start
      const lastResponse = await Notifications.getLastNotificationResponseAsync();
      if (lastResponse) {
        const { actionIdentifier, notification } = lastResponse;
        const shortcode = notification.request.content.data?.shortcode as string | undefined;
        if (actionIdentifier === 'mark_watched' && shortcode) {
          await handleMarkAsWatched(shortcode);
        } else if (actionIdentifier === Notifications.DEFAULT_ACTION_IDENTIFIER) {
          // Tapped notification body — navigate to Home after app loads
          setTimeout(async () => {
            if (shortcode) {
              try {
                const cachedJson = await AsyncStorage.getItem('@superbrain_posts_cache');
                let fullPost = null;
                if (cachedJson) {
                  const posts = JSON.parse(cachedJson);
                  fullPost = posts.find((p: any) => p.shortcode === shortcode);
                }
                if (fullPost && navigationRef.current) {
                  navigationRef.current.navigate('PostDetail', { post: fullPost });
                } else if (navigationRef.current) {
                  navigationRef.current.navigate('Home');
                }
              } catch (e) {
                if (navigationRef.current) navigationRef.current.navigate('Home');
              }
            } else if (navigationRef.current) {
              navigationRef.current.navigate('Home');
            }
          }, 500);
        }
      }

      // Schedule Watch Later notifications in background
      scheduleWatchLaterNotification().catch(() => {});
    } catch (error) {
      console.error('App initialization error:', error);
    } finally {
      setIsReady(true);
    }
  };

  if (!isReady) {
    return null;
  }

  return (
    <GestureHandlerRootView style={{ flex: 1 }}>
      <NavigationContainer
        ref={navigationRef}
        onReady={() => {
          const pending = pendingDeepLinkRef.current;
          if (pending) {
            pendingDeepLinkRef.current = null;
            setTimeout(() => dispatchDeepLink(pending), 150);
          }
        }}
        linking={{
          prefixes: [
            'superbrain://',
            'https://instagram.com', 'https://www.instagram.com',
            'https://youtube.com', 'https://www.youtube.com', 'https://youtu.be',
          ],
          config: {
            screens: {
              Splash: 'splash',
              Home: 'home',
              Library: 'library',
              Settings: 'settings',
              ShareHandler: {
                path: 'share',
                parse: {
                  url: (url: string) => decodeURIComponent(url),
                },
              },
            },
          },
        }}
      >
        <StatusBar style="light" />
        <Stack.Navigator
          initialRouteName={initialRoute}
          screenOptions={{
            headerShown: false,
            animation: 'fade',
          }}
        >
          <Stack.Screen name="Splash" component={SplashScreen} />
          <Stack.Screen name="Home" component={HomeScreen} />
          <Stack.Screen name="Library" component={LibraryScreen} />
          <Stack.Screen name="Settings" component={SettingsScreen} />
          <Stack.Screen 
            name="PostDetail" 
            component={PostDetailScreen}
            options={{ animation: 'slide_from_right' }}
          />
          <Stack.Screen 
            name="CollectionDetail" 
            component={CollectionDetailScreen}
            options={{ animation: 'slide_from_right' }}
          />
          <Stack.Screen 
            name="ShareHandler" 
            component={ShareHandlerScreen}
            options={{ 
              presentation: 'transparentModal',
              animation: 'slide_from_bottom',
              headerShown: false,
            }}
          />
          <Stack.Screen
            name="FailedAnalysis"
            component={FailedAnalysisScreen}
            options={{ animation: 'slide_from_right' }}
          />
          <Stack.Screen
            name="RetryQueue"
            component={RetryQueueScreen}
            options={{ animation: 'slide_from_right' }}
          />
          <Stack.Screen
            name="AIProvider"
            component={AIProviderScreen}
            options={{ animation: 'slide_from_right' }}
          />
          <Stack.Screen
            name="Instagram"
            component={InstagramScreen}
            options={{ animation: 'slide_from_right' }}
          />
          <Stack.Screen
            name="DataImportExport"
            component={DataImportExportScreen}
            options={{ animation: 'slide_from_right' }}
          />
          <Stack.Screen
            name="QRScanner"
            component={QRScannerScreen}
            options={{ animation: 'slide_from_bottom' }}
          />
          <Stack.Screen
            name="AddHub"
            component={AddHubScreen}
            options={{ animation: 'slide_from_right' }}
          />
          <Stack.Screen
            name="HubProfile"
            component={HubProfileScreen}
            options={{ animation: 'slide_from_right' }}
          />
          <Stack.Screen
            name="GroupDetail"
            component={GroupDetailScreen}
            options={{ animation: 'slide_from_right' }}
          />
          <Stack.Screen
            name="AddPeople"
            component={AddPeopleScreen}
            options={{ animation: 'slide_from_right' }}
          />
          <Stack.Screen
            name="GroupRequests"
            component={GroupRequestsScreen}
            options={{ animation: 'slide_from_right' }}
          />
          <Stack.Screen
            name="InviteJoin"
            component={InviteJoinScreen}
            options={{ animation: 'slide_from_bottom' }}
          />
        </Stack.Navigator>
      </NavigationContainer>
    </GestureHandlerRootView>
  );
}

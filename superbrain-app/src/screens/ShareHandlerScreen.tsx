import React, { useState, useEffect } from 'react';
import {
  View,
  Text,
  StyleSheet,
  Modal,
  TouchableOpacity,
  Image,
  ActivityIndicator,
  ScrollView,
  Dimensions,
  BackHandler,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import * as Linking from 'expo-linking';
import { NativeStackScreenProps } from '@react-navigation/native-stack';
import { RootStackParamList } from '../../App';
import { colors } from '../theme/colors';
import apiService from '../services/api';
import postsCache from '../services/postsCache';
import { parseLink } from '../services/linkId';
import { latestSharedText } from '../services/shareLink';
import { collectionsService } from '../services/collections';
import { sendImmediateWatchLaterNotification, sendImmediateSavedNotification } from '../services/notificationService';
import { Post, Collection } from '../types';
import CustomToast from '../components/CustomToast';

import { getCollectionIconName, getCollectionIconColor } from '../constants/icons';

type Props = NativeStackScreenProps<RootStackParamList, 'ShareHandler'>;

const { width } = Dimensions.get('window');

const ShareHandlerScreen = ({ route, navigation }: Props) => {
  const [url, setUrl] = useState<string | null>(null);
  const [shareId, setShareId] = useState(0); // reprocess even if the same URL arrives
  const [processing, setProcessing] = useState(true);
  const [post, setPost] = useState<Post | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [collections, setCollections] = useState<Collection[]>([]);
  const [showCollections, setShowCollections] = useState(false);
  const [loadingCollections, setLoadingCollections] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const [toast, setToast] = useState({ visible: false, message: '', type: 'info' as 'success' | 'error' | 'warning' | 'info' });

  useEffect(() => {
    getSharedUrl();
  }, [route.params?.url]);

  const getSharedUrl = async () => {
    try {
      // Reset state for new shares
      setProcessing(true);
      setPost(null);
      setError(null);
      setIsSaving(false);
      setShowCollections(false);

      // The raw deep link first: route params have been URL-decoded more than once
      const shared =
        (await latestSharedText()) || route.params?.url || (await Linking.getInitialURL());

      if (shared) {
        setUrl(shared);
        setShareId(id => id + 1);
      } else {
        console.error('ShareHandler - No URL found');
        setError('No URL to process');
        setProcessing(false);
      }
    } catch (err) {
      console.error('Error getting shared URL:', err);
      setError('Failed to get shared URL');
      setProcessing(false);
    }
  };

  useEffect(() => {
    if (url) {
      handleUrl();
    }
  }, [url, shareId]);

  // ── URL type helpers ──────────────────────────────────────────────────────

  const buildThumbnailUrl = (type: string, shortcode: string, ytId: string | null, sourceUrl: string): string => {
    if (type === 'youtube' && ytId)
      return `https://img.youtube.com/vi/${ytId}/hqdefault.jpg`;
    if (type === 'instagram')
      return `https://www.instagram.com/p/${shortcode}/media/?size=m`;
    if (type === 'webpage' && sourceUrl) {
      try {
        const origin = new URL(sourceUrl).origin;
        return `https://www.google.com/s2/favicons?sz=128&domain_url=${origin}`;
      } catch (e) {
        return '';
      }
    }
    return '';
  };

  // ── Main URL handler ──────────────────────────────────────────────────────

  const fetchInstagramCaption = async (shortcode: string): Promise<string> => {
    try {
      // Call backend endpoint to get caption
      const caption = await apiService.getPostInfo(`https://www.instagram.com/p/${shortcode}/`);
      
      if (caption && caption.title && caption.title !== 'Instagram Post') {
        return caption.title;
      }
    } catch (error) {
      // Fall back to default title
    }
    
    return 'Instagram Post';
  };

  const handleUrl = async () => {
    if (!url) {
      return;
    }

    try {
      setError(null);

      const link = parseLink(url);
      const { shortcode, contentType: urlType } = link;

      if (!shortcode) {
        setError('Could not parse this URL');
        setProcessing(false);
        return;
      }

      const thumbnailUrl = buildThumbnailUrl(urlType, shortcode, link.videoId, link.url);
      const defaultTitle =
        urlType === 'youtube' ? 'YouTube Video' :
        urlType === 'webpage' ? 'Website' :
        'Instagram Post';

      const tempPost: Post = {
        shortcode,
        url: link.url,
        username: '',
        title: 'Loading...',
        summary: '',
        tags: [],
        music: '',
        category: 'other',
        content_type: urlType,
        thumbnail_url: thumbnailUrl || undefined,
      };

      setPost(tempPost);
      setProcessing(false);

      // Load collections immediately
      loadCollections();
      setShowCollections(true);

      // For Instagram try to fetch a better title from backend
      if (urlType === 'instagram') {
        fetchInstagramCaption(shortcode).then(caption => {
          setPost(prev => prev ? { ...prev, title: caption } : null);
        }).catch(() => {
          setPost(prev => prev ? { ...prev, title: defaultTitle } : null);
        });
      } else if (urlType === 'webpage') {
        fetch(link.url)
          .then(res => res.text())
          .then(html => {
            const titleMatch = html.match(/<title[^>]*>([^<]+)<\/title>/im);
            const fetchedTitle = titleMatch ? titleMatch[1].trim() : defaultTitle;
            setPost(prev => prev ? { ...prev, title: fetchedTitle } : null);
          })
          .catch(() => {
            setPost(prev => prev ? { ...prev, title: defaultTitle } : null);
          });
      } else {
        setPost(prev => prev ? { ...prev, title: defaultTitle } : null);
      }

    } catch (err: any) {
      console.error('ShareHandler - Error processing URL:', err);
      setError('Failed to process this URL');
      setProcessing(false);
    }
  };

  const showToast = (message: string, type: 'success' | 'error' | 'warning' | 'info') => {
    setToast({ visible: true, message, type });
  };

  const loadCollections = async () => {
    try {
      setLoadingCollections(true);
      const data = await collectionsService.getCollections();
      
      // Filter: only show collections with both name and id, and that are not "All Posts"
      const userCollections = data.filter(c => 
        c.name && 
        c.id && 
        c.name !== 'All Posts' && 
        c.name !== 'Instagram Post' &&
        c.name !== 'Instagram Posts'
      );
      
      setCollections(userCollections);
    } catch (error) {
      console.error('Error loading collections:', error);
      setToast({ visible: true, message: 'Failed to load collections', type: 'error' });
    } finally {
      setLoadingCollections(false);
    }
  };

  useEffect(() => {
    if (showCollections) {
      loadCollections();
    }
  }, [showCollections]);

  /** Queue the link, show its placeholder, add it to the collection, then send it. */
  const saveShare = async (collectionId?: string) => {
    if (!post) return;
    const { shortcode } = post;

    // Stored before anything is sent: the app may exit before the server replies
    await postsCache.enqueuePendingAnalysis({
      url: post.url,
      shortcode,
      title: post.title === 'Loading...' ? '' : post.title,
      thumbnail_url: post.thumbnail_url,
      content_type: post.content_type,
      queuedAt: new Date().toISOString(),
    });

    // Placeholder so it appears in the feed; never over an already analyzed post
    const placeholderPost: Post = { ...post, processing: true };
    const cachedPosts = (await postsCache.getCachedPosts()) || [];
    if (!cachedPosts.some(p => p.shortcode === shortcode && p.analyzed_at)) {
      await postsCache.savePosts([placeholderPost]);
    }

    if (collectionId) {
      await collectionsService.addPostToCollection(collectionId, shortcode);
      // Watch Later adds get instant + daily notifications
      if (collectionId === 'default_watch_later') {
        sendImmediateWatchLaterNotification(placeholderPost).catch(() => {});
      }
    }

    // In the background; if it doesn't get through, HomeScreen resends it
    postsCache.sendPendingAnalysis(shortcode);
    sendImmediateSavedNotification(post).catch(() => {});
  };

  const saveAndExit = async (collectionId?: string) => {
    if (isSaving) return;

    try {
      setIsSaving(true);
      await saveShare(collectionId);
      const hasServer = Boolean((await apiService.getApiToken()) && (await apiService.getBaseUrl()));
      showToast(
        hasServer ? '✨ Saved — analyzing in background...' : 'Saved on this phone',
        'info',
      );

      // Return to previous app
      setTimeout(() => {
        BackHandler.exitApp();
      }, 500);
    } catch (error) {
      console.error('Error saving shared link:', error);
      showToast(collectionId ? 'Failed to add to collection' : 'Failed to save', 'error');
      setIsSaving(false);
    }
  };

  // Skip processing state, show collections immediately
  if (!url && processing) {
    return (
      <View style={styles.overlayContainer}>
        <View style={styles.backdrop}>
          <View style={styles.logoContainer}>
            <Text style={styles.logoText}>🧠</Text>
            <Text style={styles.appName}>SuperBrain</Text>
            <Text style={styles.tagline}>Save it. See it. Do it.</Text>
          </View>
        </View>
        <View style={styles.bottomSheet}>
          <View style={styles.loadingContainer}>
            <ActivityIndicator size="large" color={colors.primary} />
            <Text style={styles.loadingText}>Loading...</Text>
          </View>
        </View>
      </View>
    );
  }

  if (error) {
    return (
      <View style={styles.overlayContainer}>
        <View style={styles.backdrop}>
          <View style={styles.logoContainer}>
            <Text style={styles.logoText}>🧠</Text>
            <Text style={styles.appName}>SuperBrain</Text>
            <Text style={styles.tagline}>Save it. See it. Do it.</Text>
          </View>
        </View>
        <View style={styles.bottomSheet}>
          <View style={styles.errorContainer}>
            <Text style={styles.errorIcon}>⚠️</Text>
            <Text style={styles.errorTitle}>Error</Text>
            <Text style={styles.errorMessage}>{error}</Text>
            <TouchableOpacity style={styles.closeButton} onPress={() => navigation.replace('Home')}>
              <Text style={styles.closeButtonText}>Close</Text>
            </TouchableOpacity>
          </View>
        </View>
      </View>
    );
  }

  return (
    <View style={styles.overlayContainer}>
      <View style={styles.backdrop}>
        <View style={styles.logoContainer}>
          <Text style={styles.logoText}>🧠</Text>
          <Text style={styles.appName}>SuperBrain</Text>
          <Text style={styles.tagline}>Save it. See it. Do it.</Text>
        </View>
      </View>
      <View style={styles.bottomSheet}>
        {/* Handle bar */}
        <View style={styles.handleBar} />
        
        {/* Post Preview */}
        {post && (
          <View style={styles.postPreview}>
            {post.content_type === 'webpage' ? (
              post.thumbnail_url ? (
                <Image 
                  source={{ uri: post.thumbnail_url }} 
                  style={[styles.thumbnail, { backgroundColor: colors.backgroundSecondary }]}
                  resizeMode="cover"
                />
              ) : (
                <View style={[styles.thumbnail, { backgroundColor: colors.backgroundSecondary, justifyContent: 'center', alignItems: 'center' }]}>
                  <Ionicons name="document-text-outline" size={32} color={colors.textSecondary} />
                </View>
              )
            ) : (
              <Image 
                source={{ uri: post.thumbnail_url }} 
                style={styles.thumbnail}
                resizeMode="cover"
              />
            )}
            <View style={styles.postInfo}>
              <Text style={styles.postUrl} numberOfLines={1}>{url}</Text>
              <Text style={styles.postTitle} numberOfLines={2}>{post.title || 'Website'}</Text>
            </View>
          </View>
        )}
        
        <Text style={styles.sectionTitle}>Select Collection</Text>

        {loadingCollections ? (
          <View style={styles.collectionsLoading}>
            <ActivityIndicator size="small" color={colors.primary} />
          </View>
        ) : collections.length === 0 ? (
          <View style={styles.emptyCollections}>
            <Text style={styles.emptyText}>📁 No collections yet</Text>
            <Text style={styles.emptySubtext}>Create one in the Library tab</Text>
          </View>
        ) : (
          <ScrollView 
            horizontal 
            style={styles.collectionsScroll}
            showsHorizontalScrollIndicator={false}
            contentContainerStyle={styles.collectionsContent}
          >
            {collections.map((collection) => (
              <TouchableOpacity
                key={collection.id}
                style={[styles.collectionCard, isSaving && styles.collectionCardDisabled]}
                onPress={() => saveAndExit(collection.id)}
                disabled={isSaving}
              >
                <Ionicons
                  name={getCollectionIconName(collection.id, collection.icon) as any}
                  size={32}
                  color={getCollectionIconColor(collection.id, collection.icon)}
                />
                <Text style={styles.collectionCardName} numberOfLines={2}>{collection.name}</Text>
                <Text style={styles.collectionCardCount}>
                  {collection.postIds.length} {collection.postIds.length === 1 ? 'post' : 'posts'}
                </Text>
              </TouchableOpacity>
            ))}
          </ScrollView>
        )}

        <TouchableOpacity 
          style={[styles.doneButton, isSaving && styles.doneButtonDisabled]} 
          onPress={() => saveAndExit()}
          disabled={isSaving}
        >
          <Text style={styles.doneButtonText}>
            {isSaving ? 'Saving...' : 'Done'}
          </Text>
        </TouchableOpacity>
      </View>

      <CustomToast
        visible={toast.visible}
        message={toast.message}
        type={toast.type}
        onHide={() => setToast({ ...toast, visible: false })}
      />
    </View>
  );
};

const styles = StyleSheet.create({
  overlayContainer: {
    flex: 1,
    justifyContent: 'flex-end',
    backgroundColor: colors.background,
  },
  backdrop: {
    ...StyleSheet.absoluteFillObject,
    backgroundColor: colors.background,
    justifyContent: 'center',
    alignItems: 'center',
    paddingBottom: 200, // Move logo up to avoid bottom sheet
  },
  logoContainer: {
    alignItems: 'center',
  },
  logoText: {
    fontSize: 80,
    marginBottom: 16,
  },
  appName: {
    fontSize: 32,
    fontWeight: '700',
    color: colors.text,
    letterSpacing: 1,
    marginBottom: 8,
  },
  tagline: {
    fontSize: 18,
    fontWeight: '500',
    color: colors.textMuted,
    letterSpacing: 0.5,
  },
  bottomSheet: {
    backgroundColor: colors.background,
    borderTopLeftRadius: 20,
    borderTopRightRadius: 20,
    paddingTop: 8,
    paddingHorizontal: 20,
    paddingBottom: 40,
    maxHeight: '50%',
  },
  handleBar: {
    width: 40,
    height: 4,
    backgroundColor: colors.border,
    borderRadius: 2,
    alignSelf: 'center',
    marginBottom: 16,
  },
  postPreview: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: colors.backgroundCard,
    padding: 10,
    borderRadius: 12,
    marginBottom: 16,
    borderWidth: 1,
    borderColor: colors.border,
  },
  thumbnail: {
    width: 60,
    height: 60,
    borderRadius: 8,
    marginRight: 12,
  },
  postInfo: {
    flex: 1,
  },
  postUrl: {
    fontSize: 11,
    color: colors.textMuted,
    marginBottom: 4,
  },
  postTitle: {
    fontSize: 14,
    fontWeight: '600',
    color: colors.text,
  },
  sectionTitle: {
    fontSize: 16,
    fontWeight: '700',
    color: colors.text,
    marginBottom: 12,
  },
  collectionsLoading: {
    padding: 20,
    alignItems: 'center',
  },
  collectionsScroll: {
    marginBottom: 16,
    maxHeight: 120,
  },
  collectionsContent: {
    paddingRight: 20,
  },
  collectionCard: {
    width: 110,
    backgroundColor: colors.backgroundCard,
    borderRadius: 12,
    padding: 12,
    marginRight: 12,
    borderWidth: 1,
    borderColor: colors.border,
    alignItems: 'center',
  },
  collectionCardIcon: {
    fontSize: 32,
    marginBottom: 8,
  },
  collectionCardName: {
    fontSize: 13,
    fontWeight: '600',
    color: colors.text,
    textAlign: 'center',
    marginBottom: 4,
  },
  collectionCardCount: {
    fontSize: 11,
    color: colors.textMuted,
  },
  collectionCardDisabled: {
    opacity: 0.5,
  },
  emptyCollections: {
    padding: 20,
    alignItems: 'center',
  },
  emptyText: {
    fontSize: 15,
    color: colors.textSecondary,
    marginBottom: 4,
  },
  emptySubtext: {
    fontSize: 13,
    color: colors.textMuted,
  },
  doneButton: {
    paddingVertical: 16,
    borderRadius: 12,
    backgroundColor: colors.primary,
    alignItems: 'center',
  },
  doneButtonDisabled: {
    backgroundColor: colors.textMuted,
    opacity: 0.6,
  },
  doneButtonText: {
    fontSize: 16,
    fontWeight: '600',
    color: '#fff',
  },
  loadingContainer: {
    padding: 40,
    alignItems: 'center',
  },
  loadingText: {
    color: colors.text,
    fontSize: 16,
    marginTop: 16,
  },
  errorContainer: {
    padding: 40,
    alignItems: 'center',
  },
  errorIcon: {
    fontSize: 48,
    marginBottom: 16,
  },
  errorTitle: {
    fontSize: 24,
    fontWeight: '700',
    color: colors.text,
    marginBottom: 12,
  },
  errorMessage: {
    fontSize: 16,
    color: colors.textSecondary,
    textAlign: 'center',
    marginBottom: 24,
  },
  closeButton: {
    paddingVertical: 16,
    paddingHorizontal: 32,
    backgroundColor: colors.primary,
    borderRadius: 12,
    alignItems: 'center',
  },
  closeButtonText: {
    fontSize: 16,
    fontWeight: '600',
    color: '#fff',
  },
});

export default ShareHandlerScreen;


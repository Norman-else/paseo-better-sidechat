import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { memo, useEffect, useState } from "react";
import { Image, Modal, Pressable, Text, useWindowDimensions, View } from "react-native";
import type { DerivedPalette } from "../shared/appearance";
import { buildImageDataUri, type SidechatTimelineImage } from "../shared/attachments";
import { readUploadedImageRpc } from "../shared/contracts";
import { pointerCursorStyle, watchEscapeKey } from "./web";

export const PASEO_IMAGE_THUMBNAIL_SIZE = 48;
export const PASEO_IMAGE_THUMBNAIL_RADIUS = 8;

export interface LightboxImagePreview {
  uri: string;
  fileName: string;
}

const MAX_IMAGE_URI_CACHE = 160;
const uploadedImageUriCache = new Map<string, string>();
const inFlightImageLoads = new Map<string, Promise<string | null>>();

export function primeUploadedImageCache(path: string, dataUri: string): void {
  const key = path.trim();
  if (!key || !dataUri) return;
  if (uploadedImageUriCache.has(key)) {
    uploadedImageUriCache.delete(key);
  }
  uploadedImageUriCache.set(key, dataUri);
  while (uploadedImageUriCache.size > MAX_IMAGE_URI_CACHE) {
    const oldest = uploadedImageUriCache.keys().next().value;
    if (!oldest) break;
    uploadedImageUriCache.delete(oldest);
  }
}

function getCachedUploadedImageUri(path: string | undefined): string | null {
  if (!path) return null;
  const key = path.trim();
  if (!key) return null;
  const hit = uploadedImageUriCache.get(key);
  if (!hit) return null;
  uploadedImageUriCache.delete(key);
  uploadedImageUriCache.set(key, hit);
  return hit;
}

export function useResolvedImageUri(image: {
  path?: string;
  dataUri?: string;
  mimeType: string;
}): { uri: string | null; failed: boolean } {
  const callReadUploadedImage = useRpc(readUploadedImageRpc);
  const immediateUri = image.dataUri || getCachedUploadedImageUri(image.path);
  const [loaded, setLoaded] = useState<{
    path: string;
    uri: string | null;
    failed: boolean;
  } | null>(null);

  useEffect(() => {
    if (immediateUri || !image.path) return;
    const pathKey = image.path.trim();
    if (!pathKey) return;

    let cancelled = false;
    let promise = inFlightImageLoads.get(pathKey);
    if (!promise) {
      promise = callReadUploadedImage({
        path: pathKey,
        mimeType: image.mimeType,
      })
        .then((res) => {
          const uri = buildImageDataUri(res.mimeType || image.mimeType, res.dataBase64);
          primeUploadedImageCache(pathKey, uri);
          return uri;
        })
        .catch(() => null)
        .finally(() => {
          inFlightImageLoads.delete(pathKey);
        });
      inFlightImageLoads.set(pathKey, promise);
    }

    void promise.then((uri) => {
      if (cancelled) return;
      setLoaded({ path: pathKey, uri, failed: !uri });
    });

    return () => {
      cancelled = true;
    };
  }, [callReadUploadedImage, immediateUri, image.mimeType, image.path]);

  if (immediateUri) {
    return { uri: immediateUri, failed: false };
  }
  if (image.path && loaded?.path === image.path.trim()) {
    return { uri: loaded.uri, failed: loaded.failed };
  }
  return { uri: null, failed: false };
}

/**
 * Matches Paseo's `AttachmentPill` + `AttachmentThumbnail` (`48x48`, `borderRadius: 8`,
 * `borderColor: borderAccent`, hover-revealed floating `24x24` circular close badge at `top: -8, left: -8`).
 */
export const SidechatImageThumbnailTile = memo(function SidechatImageThumbnailTile({
  image,
  theme,
  palette,
  size = PASEO_IMAGE_THUMBNAIL_SIZE,
  isTouch = false,
  disabled = false,
  openAccessibilityLabel,
  removeAccessibilityLabel,
  onOpen,
  onRemove,
}: {
  image: Pick<SidechatTimelineImage, "fileName" | "mimeType" | "path" | "dataUri">;
  theme: PluginTheme;
  palette: DerivedPalette;
  size?: number;
  isTouch?: boolean;
  disabled?: boolean;
  openAccessibilityLabel: string;
  removeAccessibilityLabel?: string;
  onOpen?: (preview: LightboxImagePreview) => void;
  onRemove?: () => void;
}) {
  const { colors } = theme;
  const { uri, failed } = useResolvedImageUri(image);
  const [tileHovered, setTileHovered] = useState(false);
  const [closeHovered, setCloseHovered] = useState(false);
  const [renderFailed, setRenderFailed] = useState(false);

  useEffect(() => {
    setRenderFailed(false);
  }, [uri]);

  const showClose = Boolean(onRemove) && (isTouch || tileHovered || closeHovered);
  const isInteractive = Boolean(onOpen && uri && !renderFailed && !disabled);

  return (
    <View style={{ position: "relative", overflow: "visible" }}>
      <Pressable
        accessibilityRole={isInteractive ? "button" : undefined}
        accessibilityLabel={openAccessibilityLabel}
        disabled={!isInteractive}
        onPress={() => {
          if (uri && !renderFailed) {
            onOpen?.({ uri, fileName: image.fileName });
          }
        }}
        onHoverIn={() => setTileHovered(true)}
        onHoverOut={() => setTileHovered(false)}
        style={({ pressed }: { pressed: boolean }) => [
          {
            width: size,
            height: size,
            borderRadius: PASEO_IMAGE_THUMBNAIL_RADIUS,
            borderWidth: 1,
            borderColor: palette.borderAccent,
            backgroundColor: colors.surface1,
            overflow: "hidden",
            alignItems: "center",
            justifyContent: "center",
            opacity: pressed && isInteractive ? 0.85 : 1,
          },
          isInteractive ? pointerCursorStyle : undefined,
        ]}
      >
        {uri && !renderFailed ? (
          <Image
            source={{ uri }}
            style={{ width: size, height: size }}
            resizeMode="cover"
            onError={() => setRenderFailed(true)}
          />
        ) : failed || renderFailed ? (
          <Icon name="Image" size={18} color={colors.foregroundMuted} />
        ) : null}
      </Pressable>

      {onRemove ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={removeAccessibilityLabel ?? `Remove ${image.fileName}`}
          disabled={disabled || !showClose}
          onPress={onRemove}
          onHoverIn={() => setCloseHovered(true)}
          onHoverOut={() => setCloseHovered(false)}
          style={({ pressed }: { pressed: boolean }) => [
            {
              position: "absolute",
              top: -8,
              left: -8,
              width: 24,
              height: 24,
              borderRadius: 12,
              backgroundColor: pressed ? colors.surface1 : colors.surface2,
              borderWidth: 1,
              borderColor: colors.border,
              alignItems: "center",
              justifyContent: "center",
              zIndex: 2,
              opacity: showClose ? 1 : 0,
              pointerEvents: showClose ? "auto" : "none",
            },
            showClose ? pointerCursorStyle : undefined,
          ]}
        >
          <Icon name="X" size={12} color={colors.foregroundMuted} />
        </Pressable>
      ) : null}
    </View>
  );
});

export const SidechatImageLightbox = memo(function SidechatImageLightbox({
  preview,
  onClose,
}: {
  preview: LightboxImagePreview | null;
  onClose(): void;
}) {
  const { width: windowWidth, height: windowHeight } = useWindowDimensions();

  useEffect(() => {
    if (!preview) return;
    return watchEscapeKey(onClose);
  }, [preview, onClose]);

  if (!preview) return null;

  const maxImgWidth = Math.max(240, Math.min(windowWidth - 48, 1280));
  const maxImgHeight = Math.max(200, Math.min(windowHeight - 104, 880));

  return (
    <Modal
      transparent
      animationType="fade"
      statusBarTranslucent
      visible
      onRequestClose={onClose}
    >
      <View
        style={{
          flex: 1,
          alignItems: "center",
          justifyContent: "center",
          backgroundColor: "rgba(0, 0, 0, 0.84)",
          padding: 24,
        }}
      >
        {/* Full-screen scrim backdrop */}
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Close image preview"
          onPress={onClose}
          style={{
            position: "absolute",
            top: 0,
            right: 0,
            bottom: 0,
            left: 0,
          }}
        />

        {/* Top-right close button */}
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Close image preview"
          onPress={onClose}
          style={({ pressed, hovered }: { pressed: boolean; hovered?: boolean }) => [
            {
              position: "absolute",
              top: 18,
              right: 18,
              width: 36,
              height: 36,
              borderRadius: 18,
              backgroundColor:
                pressed || hovered ? "rgba(255, 255, 255, 0.22)" : "rgba(255, 255, 255, 0.12)",
              borderWidth: 1,
              borderColor: "rgba(255, 255, 255, 0.18)",
              alignItems: "center",
              justifyContent: "center",
              zIndex: 3,
            },
            pointerCursorStyle,
          ]}
        >
          <Icon name="X" size={18} color="#FFFFFF" />
        </Pressable>

        {/* Centered image */}
        <View
          pointerEvents="box-none"
          style={{
            alignItems: "center",
            justifyContent: "center",
            gap: 12,
            zIndex: 2,
          }}
        >
          <Image
            source={{ uri: preview.uri }}
            style={{
              width: maxImgWidth,
              height: maxImgHeight,
              borderRadius: 8,
            }}
            resizeMode="contain"
          />
          {preview.fileName ? (
            <View
              style={{
                paddingHorizontal: 12,
                paddingVertical: 4,
                borderRadius: 999,
                backgroundColor: "rgba(0, 0, 0, 0.65)",
                borderWidth: 1,
                borderColor: "rgba(255, 255, 255, 0.14)",
              }}
            >
              <Text
                numberOfLines={1}
                style={{
                  color: "rgba(255, 255, 255, 0.88)",
                  fontSize: 12,
                  maxWidth: maxImgWidth,
                }}
              >
                {preview.fileName}
              </Text>
            </View>
          ) : null}
        </View>
      </View>
    </Modal>
  );
});

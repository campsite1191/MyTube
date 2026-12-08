/**
 * Hand-written shapes for the InnerTube JSON YouTube TV returns (browse/watch
 * responses, commands, feed renderers). These are intentionally partial:
 * InnerTube payloads are huge and versioned without notice, so each interface
 * covers only the fields the mods actually read, and every field is optional
 * unless the code depends on it being present. The `[key: string]: unknown`
 * index signatures keep the shapes usable when YouTube adds fields.
 */
interface TextRun {
  text?: string;
}

/** A YouTube formatted-text node: plain `simpleText`, raw `content`, or `runs`. */
export interface FormattedText {
  simpleText?: string;
  content?: string;
  runs?: TextRun[];
}

/** One image URL at a known size, as served in a `thumbnails` array. */
export interface Thumbnail {
  url: string;
  width: number;
  height: number;
}

/** Navigation target for a watch page; `params` carries playback context (e.g. list position). */
export interface WatchEndpoint {
  videoId?: string;
  params?: string;
  playlistId?: string;
}

interface BrowseEndpoint {
  browseId?: string;
  params?: string;
}

export interface CustomActionPayload {
  action: string;
  parameters?: unknown;
}

/**
 * A single InnerTube command object. Only the endpoints the mods inspect or
 * rewrite are typed; anything else flows through the index signature, since
 * YouTube adds command shapes faster than these types can track them.
 */
export interface InnertubeCommand {
  clickTrackingParams?: string | null;
  watchEndpoint?: WatchEndpoint;
  browseEndpoint?: BrowseEndpoint;
  customAction?: CustomActionPayload;
  signalAction?: { signal: string };
  openPopupAction?: Record<string, unknown>;
  setClientSettingEndpoint?: {
    settingDatas?: Array<{
      clientSettingEnum?: { item: string };
      boolValue?: boolean;
      intValue?: string | number;
    }>;
  };
  showMenuCommand?: {
    contentId?: string;
    thumbnail?: { thumbnails?: Thumbnail[] };
    title?: FormattedText;
    subtitle?: FormattedText;
    menu?: {
      menuRenderer?: {
        items?: Array<Record<string, unknown>>;
      };
    };
  };
  commandExecutorCommand?: {
    commands?: InnertubeCommand[];
  };
  playlistEditEndpoint?: {
    customAction?: CustomActionPayload;
  };
  ypcGetOffersEndpoint?: Record<string, unknown>;
  reelWatchEndpoint?: Record<string, unknown>;
  showEngagementPanelEndpoint?: {
    identifier?: { tag?: string };
    globalConfiguration?: { params?: string };
  };
  [key: string]: unknown;
}

interface BadgeNode {
  label?: string;
  badgeText?: string;
  text?: string;
  badgeLabel?: string;
  style?: string;
  badgeStyle?: string;
}

/** A feed tile (home/search results) in the older `tileRenderer` shape. */
export interface TileRenderer {
  contentId?: string;
  style?: string;
  contentType?: string;
  tvhtml5ShelfRendererType?: string;
  header?: {
    tileHeaderRenderer?: {
      thumbnail?: { thumbnails?: Thumbnail[] };
      thumbnailOverlays?: Array<Record<string, unknown>>;
    };
  };
  metadata?: {
    tileMetadataRenderer?: {
      title?: FormattedText;
      lines?: Array<Record<string, unknown>>;
    };
  };
  menu?: {
    menuRenderer?: {
      items?: Array<Record<string, unknown>>;
    };
  };
  onSelectCommand?: InnertubeCommand;
  onLongPressCommand?: InnertubeCommand;
  [key: string]: unknown;
}

/** A feed tile in the newer `lockupViewModel` shape (same role as `TileRenderer`). */
export interface LockupViewModel {
  contentId?: string;
  contentType?: string;
  contentImage?: {
    thumbnailViewModel?: {
      image?: { sources?: Thumbnail[] };
      overlays?: Array<Record<string, unknown>>;
    };
    collectionThumbnailViewModel?: {
      primaryThumbnail?: {
        thumbnailViewModel?: {
          image?: { sources?: Thumbnail[] };
        };
      };
    };
  };
  metadata?: {
    lockupMetadataViewModel?: {
      title?: FormattedText;
      metadata?: Record<string, unknown>;
    };
  };
  rendererContext?: {
    commandContext?: {
      onTap?: { innertubeCommand?: InnertubeCommand };
      onLongPress?: { innertubeCommand?: InnertubeCommand };
    };
  };
  [key: string]: unknown;
}

interface ShelfRenderer {
  title?: FormattedText | string;
  headerRenderer?: {
    shelfHeaderRenderer?: {
      title?: FormattedText | string;
    };
  };
  content?: Record<string, unknown>;
  tvhtml5ShelfRendererType?: string;
  [key: string]: unknown;
}

/**
 * One entry in a feed `contents` array. YouTube TV nests items inside
 * `richItemRenderer.content` and mixes tiles, shelves, and one-off renderers
 * (ads, nudges, surveys), so consumers must unwrap and check the shape before
 * reading anything — see `unwrapFeedItem`.
 */
export interface FeedItem {
  adSlotRenderer?: unknown;
  feedNudgeRenderer?: unknown;
  surveyRenderer?: unknown;
  questionnaireRenderer?: unknown;
  richItemRenderer?: { content?: FeedItem };
  shelfRenderer?: ShelfRenderer;
  tileRenderer?: TileRenderer;
  lockupViewModel?: LockupViewModel;
  shortsLockupViewModel?: Record<string, unknown>;
  title?: FormattedText | string;
  badge?: BadgeNode;
  badgeRenderer?: BadgeNode;
  badgeText?: BadgeNode;
  badgeLabel?: BadgeNode;
  [key: string]: unknown;
}

/**
 * One adaptive (separate audio/video) stream format from a player's
 * `streamingData`. `audioTrack` is how the preferred-audio feature finds the
 * original-language track; `isAutoDubbed` marks YouTube's auto-dubbed audio.
 */
export interface AdaptiveFormat {
  itag?: number;
  mimeType: string;
  audioTrack?: {
    id?: string;
    displayName?: string;
    audioIsDefault?: boolean;
    isAutoDubbed?: boolean;
  };
  [key: string]: unknown;
}

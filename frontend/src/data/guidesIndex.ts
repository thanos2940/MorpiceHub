import type {
  GuideId,
  GuideIndexItem,
  GuideLang,
  LocalizedGuideContent,
} from "./guidesTypes";

export const guidesIndex: GuideIndexItem[] = [
  {
    "id": "playback-quality",
    "icon": "gauge",
    "category": "playback",
    "badge": {
      "el": "Ποιότητα εικόνας",
      "en": "Picture quality"
    },
    "title": {
      "el": "Κολλήματα & Ποιότητα Εικόνας",
      "en": "Fix Buffering & Video Quality"
    },
    "subtitle": {
      "el": "Η #1 ρύθμιση που σταματάει τα κολλήματα και επαναφέρει πεντακάθαρη εικόνα",
      "en": "The #1 setting that stops stuttering and restores crisp crystal-clear picture"
    },
    "platforms": [
      {
        "id": "tv",
        "name": {
          "el": "Smart TV (Samsung / LG / Android / PS5)",
          "en": "Smart TV (Samsung / LG / Android / PS5)"
        },
        "shortName": {
          "el": "Smart TV",
          "en": "Smart TV"
        },
        "icon": "tv",
        "deviceType": "tv",
        "remoteTip": {
          "el": "Πάτα το αριστερό βέλος στο τηλεχειριστήριο για να ανοίξει η πλαϊνή μπάρα και κατέβα στο Settings",
          "en": "Press Left on your remote to open the left rail, then scroll down to Settings"
        },
        "schematicType": "tv-quality",
        "screenshotFilename": "tv-quality.png",
        "stepCount": 3
      },
      {
        "id": "apple-tv",
        "name": {
          "el": "Apple TV",
          "en": "Apple TV"
        },
        "shortName": {
          "el": "Apple TV",
          "en": "Apple TV"
        },
        "icon": "apple-tv",
        "deviceType": "tv",
        "remoteTip": {
          "el": "Πάτα πάνω στο Siri Remote για την πάνω μπάρα και διάλεξε το Προφίλ σου δεξιά",
          "en": "Swipe up on the Siri Remote to reach the top bar and select your Profile avatar on the right"
        },
        "schematicType": "tv-quality",
        "screenshotFilename": "appletv-quality.png",
        "stepCount": 2
      },
      {
        "id": "mobile",
        "name": {
          "el": "Κινητό / Tablet (iOS & Android)",
          "en": "Mobile / Tablet (iOS & Android)"
        },
        "shortName": {
          "el": "Κινητό / Tablet",
          "en": "Mobile / Tablet"
        },
        "icon": "mobile",
        "deviceType": "mobile",
        "remoteTip": {
          "el": "Νέο Plex Mobile: Πάτα τη φωτογραφία προφίλ πάνω δεξιά → Settings (γρανάζι)",
          "en": "New Plex Mobile: Tap your profile avatar at the top right → Settings (gear)"
        },
        "schematicType": "mobile-quality",
        "screenshotFilename": "mobile-quality.png",
        "stepCount": 2
      },
      {
        "id": "web",
        "name": {
          "el": "Υπολογιστής (Web / Desktop)",
          "en": "Web Browser & Desktop App"
        },
        "shortName": {
          "el": "Υπολογιστής",
          "en": "Web / Desktop"
        },
        "icon": "web",
        "deviceType": "web",
        "schematicType": "web-quality",
        "screenshotFilename": "web-quality.png",
        "stepCount": 2
      }
    ]
  },
  {
    "id": "subtitles",
    "icon": "captions",
    "category": "subtitles",
    "badge": {
      "el": "Υπότιτλοι",
      "en": "Subtitles"
    },
    "title": {
      "el": "Ελληνικοί Υπότιτλοι & Burn Subtitles",
      "en": "Greek Subtitles & Burn-In Fix"
    },
    "subtitle": {
      "el": "Πώς να διαλέγεις ελληνικούς υπότιτλους SRT και να ρυθμίσεις το Burn Subtitles ώστε να μην κολλάει ποτέ",
      "en": "How to pick Greek SRT subtitles and configure Burn Subtitles so playback stays Direct Play"
    },
    "platforms": [
      {
        "id": "tv",
        "name": {
          "el": "Smart TV (Samsung / LG / Android / Apple TV)",
          "en": "Smart TV (Samsung / LG / Android / Apple TV)"
        },
        "shortName": {
          "el": "Smart TV",
          "en": "Smart TV"
        },
        "icon": "tv",
        "deviceType": "tv",
        "remoteTip": {
          "el": "Ενώ παίζει το βίντεο, πάτα OK ή Κάτω Βέλος για τα χειριστήρια → [CC]",
          "en": "While playing, press OK or Down Arrow to show controls → [CC]"
        },
        "schematicType": "tv-subtitles",
        "screenshotFilename": "tv-subtitles.png",
        "stepCount": 3
      },
      {
        "id": "mobile",
        "name": {
          "el": "Κινητό / Tablet (iOS & Android)",
          "en": "Mobile / Tablet (iOS & Android)"
        },
        "shortName": {
          "el": "Κινητό / Tablet",
          "en": "Mobile / Tablet"
        },
        "icon": "mobile",
        "deviceType": "mobile",
        "remoteTip": {
          "el": "Πάτα μία φορά στην οθόνη του βίντεο → εικονίδιο [CC]",
          "en": "Tap once on the video screen → [CC] icon"
        },
        "schematicType": "mobile-subtitles",
        "screenshotFilename": "mobile-subtitles.png",
        "stepCount": 3
      },
      {
        "id": "web",
        "name": {
          "el": "Υπολογιστής (Web / Desktop)",
          "en": "Web Browser & Desktop App"
        },
        "shortName": {
          "el": "Υπολογιστής",
          "en": "Web / Desktop"
        },
        "icon": "web",
        "deviceType": "web",
        "schematicType": "web-subtitles",
        "screenshotFilename": "web-subtitles.png",
        "stepCount": 2
      }
    ]
  },
  {
    "id": "pin-libraries",
    "icon": "pin",
    "category": "setup",
    "badge": {
      "el": "Βιβλιοθήκες",
      "en": "Libraries"
    },
    "title": {
      "el": "Βάλε τις Βιβλιοθήκες στα Αγαπημένα",
      "en": "Favorite & Pin the Morpice Libraries"
    },
    "subtitle": {
      "el": "Μην ψάχνεις κάθε φορά — βάλε Ταινίες & Σειρές του Morpice στα Αγαπημένα / Sidebar για άμεση πρόσβαση",
      "en": "Stop digging through menus — favorite or pin Morpice Movies & TV Shows so they are always one tap away"
    },
    "platforms": [
      {
        "id": "mobile",
        "name": {
          "el": "Κινητό / Tablet (Νέο Plex App)",
          "en": "Mobile / Tablet (New Plex App)"
        },
        "shortName": {
          "el": "Κινητό / Tablet",
          "en": "Mobile / Tablet"
        },
        "icon": "mobile",
        "deviceType": "mobile",
        "remoteTip": {
          "el": "Κράτα πατημένη την καρτέλα «Libraries» κάτω για να ανοίξουν αμέσως τα αγαπημένα σου!",
          "en": "Tip: Long-press the 'Libraries' bottom tab anytime to jump straight to your favorites!"
        },
        "schematicType": "mobile-pin",
        "screenshotFilename": "mobile-pin.png",
        "stepCount": 2
      },
      {
        "id": "tv",
        "name": {
          "el": "Smart TV (Samsung / LG / Android / PS5)",
          "en": "Smart TV (Samsung / LG / Android / PS5)"
        },
        "shortName": {
          "el": "Smart TV",
          "en": "Smart TV"
        },
        "icon": "tv",
        "deviceType": "tv",
        "remoteTip": {
          "el": "Πήγαινε αριστερά στο πλαϊνό μενού και κατέβα στο «More >»",
          "en": "Press Left to open the side rail and scroll down to 'More >'"
        },
        "schematicType": "tv-pin",
        "screenshotFilename": "tv-pin.png",
        "stepCount": 3
      },
      {
        "id": "web",
        "name": {
          "el": "Υπολογιστής (Web / Desktop)",
          "en": "Web Browser & Desktop App"
        },
        "shortName": {
          "el": "Υπολογιστής",
          "en": "Web / Desktop"
        },
        "icon": "web",
        "deviceType": "web",
        "schematicType": "web-pin",
        "screenshotFilename": "web-pin.png",
        "stepCount": 1
      }
    ]
  },
  {
    "id": "getting-started",
    "icon": "rocket",
    "category": "setup",
    "badge": {
      "el": "Νέος Χρήστης",
      "en": "New User"
    },
    "title": {
      "el": "Ξεκινώντας με το Plex",
      "en": "Getting Started with Plex"
    },
    "subtitle": {
      "el": "Δέξου την πρόσκληση, κατέβασε την εφαρμογή και συνδέσου σε λιγότερο από 3 λεπτά",
      "en": "Accept your invite, install Plex, and start watching in less than 3 minutes"
    },
    "platforms": [
      {
        "id": "tv",
        "name": {
          "el": "Τηλεόραση & Όλες οι Συσκευές",
          "en": "TV & All Devices"
        },
        "icon": "tv",
        "deviceType": "tv",
        "remoteTip": {
          "el": "Στην τηλεόραση εμφανίζεται 4ψήφιος κωδικός για σύνδεση σε 5 δευτερόλεπτα από το plex.tv/link",
          "en": "Your TV displays a 4-character code to link in 5 seconds via plex.tv/link"
        },
        "schematicType": "account-invite",
        "screenshotFilename": "getting-started.png",
        "stepCount": 3
      }
    ]
  },
  {
    "id": "request-content",
    "icon": "plus",
    "category": "requests",
    "badge": {
      "el": "Αιτήματα",
      "en": "Requests"
    },
    "title": {
      "el": "Πώς να Ζητήσεις Ταινία ή Σειρά",
      "en": "Request Movies & TV Shows"
    },
    "subtitle": {
      "el": "Πρόσθεσέ το στο Watchlist του Plex ή ζήτησέ το κατευθείαν από τον Βοηθό",
      "en": "Add it to your Plex Watchlist or ask the Assistant directly to download it"
    },
    "platforms": [
      {
        "id": "tv",
        "name": {
          "el": "Μέσω Plex Watchlist (Κινητό / TV / Web)",
          "en": "Via Plex Watchlist (Mobile / TV / Web)"
        },
        "shortName": {
          "el": "Plex Watchlist",
          "en": "Plex Watchlist"
        },
        "icon": "tv",
        "deviceType": "tv",
        "remoteTip": {
          "el": "Κάνε Search σε όλο το Plex (Discover) και πάτα το εικονίδιο σελιδοδείκτη «Add to Watchlist»",
          "en": "Search across all of Plex (Discover) and select the 'Add to Watchlist' bookmark icon"
        },
        "schematicType": "watchlist",
        "screenshotFilename": "watchlist.png",
        "stepCount": 2
      },
      {
        "id": "mobile",
        "name": {
          "el": "Μέσω του Βοηθού MorpiceHub",
          "en": "Via MorpiceHub Assistant"
        },
        "shortName": {
          "el": "Βοηθός MorpiceHub",
          "en": "MorpiceHub Assistant"
        },
        "icon": "mobile",
        "deviceType": "mobile",
        "schematicType": "watchlist",
        "screenshotFilename": "assistant-request.png",
        "stepCount": 1
      }
    ]
  }
];

export function getGuideIndexById(id: string | undefined): GuideIndexItem | undefined {
  if (!id) return undefined;
  return guidesIndex.find((g) => g.id === id);
}

const GUIDE_CONTENT_LOADERS: Record<
  GuideId,
  Record<GuideLang, () => Promise<{ default: LocalizedGuideContent }>>
> = {
  "playback-quality": {
    el: () => import("./guides/playback-quality.el"),
    en: () => import("./guides/playback-quality.en"),
  },
  subtitles: {
    el: () => import("./guides/subtitles.el"),
    en: () => import("./guides/subtitles.en"),
  },
  "pin-libraries": {
    el: () => import("./guides/pin-libraries.el"),
    en: () => import("./guides/pin-libraries.en"),
  },
  "getting-started": {
    el: () => import("./guides/getting-started.el"),
    en: () => import("./guides/getting-started.en"),
  },
  "request-content": {
    el: () => import("./guides/request-content.el"),
    en: () => import("./guides/request-content.en"),
  },
};

export async function loadGuideContent(
  guideId: GuideId,
  lang: GuideLang,
): Promise<LocalizedGuideContent> {
  const mod = await GUIDE_CONTENT_LOADERS[guideId][lang]();
  return mod.default;
}

export function warmGuideContent(guideId: GuideId, lang: GuideLang): void {
  void GUIDE_CONTENT_LOADERS[guideId][lang]().catch(() => {});
}

import type { DeviceType, PlexSceneId, SchematicType } from "../components/DeviceFrame";

export interface GuideStep {
  stepNumber: number;
  scene: PlexSceneId;
  action: { el: string; en: string };
  details: { el: string[]; en: string[] };
  highlightLabel?: { el: string; en: string };
}

export interface GuidePlatform {
  id: "tv" | "apple-tv" | "mobile" | "web";
  name: { el: string; en: string };
  icon: "tv" | "apple-tv" | "mobile" | "web";
  deviceType: DeviceType;
  remoteTip?: { el: string; en: string };
  schematicType: SchematicType;
  screenshotFilename: string;
  steps: GuideStep[];
  proTip?: { el: string; en: string };
  watchOut?: { el: string; en: string };
}

export interface InteractiveGuide {
  id: string;
  icon: string;
  category: "playback" | "subtitles" | "setup" | "requests";
  badge: { el: string; en: string };
  title: { el: string; en: string };
  subtitle: { el: string; en: string };
  summary: { el: string; en: string };
  whyItHappens: { el: string; en: string };
  platforms: GuidePlatform[];
}

export const guidesData: InteractiveGuide[] = [
  {
    id: "playback-quality",
    icon: "gauge",
    category: "playback",
    badge: { el: "Ποιότητα εικόνας", en: "Picture quality" },
    title: {
      el: "Κολλήματα & Ποιότητα Εικόνας",
      en: "Fix Buffering & Video Quality",
    },
    subtitle: {
      el: "Η #1 ρύθμιση που σταματάει τα κολλήματα και επαναφέρει πεντακάθαρη εικόνα",
      en: "The #1 setting that stops stuttering and restores crisp crystal-clear picture",
    },
    summary: {
      el: "Το Plex από προεπιλογή περιορίζει την ποιότητα σε χαμηλή ανάλυση (720p / 2 Mbps) εκτός σπιτιού. Αλλάζοντάς το σε «Maximum / Original» και κλείνοντας το Auto Adjust Quality, το βίντεο παίζει απευθείας (Direct Play) χωρίς καθυστερήσεις.",
      en: "By default, Plex caps video quality at 720p / 2 Mbps on remote connections. Setting it to 'Maximum / Original' and turning off Auto Adjust Quality lets your device Direct Play without server strain.",
    },
    whyItHappens: {
      el: "Όταν η ποιότητα είναι περιορισμένη, ο server αναγκάζεται να μετατρέψει (transcode) το βίντεο live. Αν η επεξεργασία δεν προλαβαίνει, η εικόνα θολώνει ή κάνει buffering.",
      en: "When quality is restricted, the server is forced to transcode the video in real-time. If the hardware can't keep up, the picture softens or pauses to buffer.",
    },
    platforms: [
      {
        id: "tv",
        name: { el: "Smart TV (Samsung / LG / Android / PS5)", en: "Smart TV (Samsung / LG / Android / PS5)" },
        icon: "tv",
        deviceType: "tv",
        remoteTip: {
          el: "Πάτα το αριστερό βέλος στο τηλεχειριστήριο για να ανοίξει η πλαϊνή μπάρα και κατέβα στο Settings",
          en: "Press Left on your remote to open the left rail, then scroll down to Settings",
        },
        schematicType: "tv-quality",
        screenshotFilename: "tv-quality.png",
        steps: [
          {
            stepNumber: 1,
            scene: "tv-quality-1",
            action: {
              el: "Άνοιξε τις Ρυθμίσεις (Settings)",
              en: "Open Settings in the Plex TV App",
            },
            details: {
              el: [
                "Στην αρχική οθόνη του Plex, πάτα αριστερά για να ανοίξει το πλαϊνό μενού.",
                "Κατέβα κάτω κάτω και διάλεξε το γρανάζι «Settings» (σε κάποιες TV είναι πάνω δεξιά στο όνομά σου → Settings).",
              ],
              en: [
                "On the Plex home screen, press Left to expand the left navigation rail.",
                "Scroll to the bottom and select the gear icon 'Settings' (on some TVs it is under your profile name at the top right).",
              ],
            },
            highlightLabel: { el: "Settings (Γρανάζι)", en: "Settings (Gear)" },
          },
          {
            stepNumber: 2,
            scene: "tv-quality-2",
            action: {
              el: "Μπες στο «Video Quality» → «Remote Streaming»",
              en: "Open 'Video Quality' → 'Remote Streaming'",
            },
            details: {
              el: [
                "Στην αριστερή λίστα των ρυθμίσεων διάλεξε «Video Quality» (σε παλιότερες εκδόσεις: «Video»).",
                "Κλείσε το «Auto Adjust Quality» (Off) και άνοιξε το «Play smaller videos at original quality» (On).",
                "Μετά πάτα «Remote Streaming».",
              ],
              en: [
                "In the left settings rail, choose 'Video Quality' (older versions: 'Video').",
                "Turn 'Auto Adjust Quality' Off and enable 'Play smaller videos at original quality' (On).",
                "Then select 'Remote Streaming'.",
              ],
            },
            highlightLabel: { el: "Video Quality → Remote Streaming", en: "Video Quality → Remote Streaming" },
          },
          {
            stepNumber: 3,
            scene: "tv-quality-3",
            action: {
              el: "Διάλεξε «Maximum» (ή «Original»)",
              en: "Select 'Maximum' (or 'Original')",
            },
            details: {
              el: [
                "Πάτα OK στο τηλεχειριστήριο και διάλεξε «Maximum» (Μέγιστη) ή «Original» (Αρχική).",
                "Αν υπάρχει ξεχωριστή ρύθμιση «Home Streaming», βάλε κι αυτή σε «Maximum».",
              ],
              en: [
                "Press OK on your remote and select 'Maximum' or 'Original'.",
                "If there is a separate 'Home Streaming' option, set it to 'Maximum' as well.",
              ],
            },
            highlightLabel: { el: "Remote Streaming: Maximum", en: "Remote Streaming: Maximum" },
          },
        ],
        proTip: {
          el: "Κάν' το μία φορά σε κάθε τηλεόραση του σπιτιού — η ρύθμιση αποθηκεύεται τοπικά στη συσκευή.",
          en: "Repeat this once per TV device in your home — Plex stores quality settings per device.",
        },
        watchOut: {
          el: "Σε νεότερες εκδόσεις μπορεί να δεις «Quality Suggestions». Αν είναι ενεργό, το Plex προτείνει μόνο του πτώση ποιότητας αν κολλήσει — και εμφανίζεται όριο «Maximum Remote Quality». Άφησέ το στο Unlimited / Maximum.",
          en: "Newer TV apps may show 'Quality Suggestions'. When enabled, it replaces manual caps with 'Maximum Remote Quality' — leave that set to Unlimited / Maximum.",
        },
      },
      {
        id: "apple-tv",
        name: { el: "Apple TV", en: "Apple TV" },
        icon: "apple-tv",
        deviceType: "tv",
        remoteTip: {
          el: "Πάτα πάνω στο Siri Remote για την πάνω μπάρα και διάλεξε το Προφίλ σου δεξιά",
          en: "Swipe up on the Siri Remote to reach the top bar and select your Profile avatar on the right",
        },
        schematicType: "tv-quality",
        screenshotFilename: "appletv-quality.png",
        steps: [
          {
            stepNumber: 1,
            scene: "appletv-quality-1",
            action: {
              el: "Πάνω μπάρα → Προφίλ → Settings",
              en: "Top Bar → Profile Avatar → Settings",
            },
            details: {
              el: [
                "Στην αρχική οθόνη του Plex στο Apple TV, πάτα προς τα πάνω για να φτάσεις στην πάνω μπάρα.",
                "Διάλεξε το κυκλικό εικονίδιο του προφίλ σου δεξιά και μετά «Settings».",
              ],
              en: [
                "On the Apple TV Plex home screen, swipe up to reach the top bar.",
                "Select your circular profile avatar on the right, then open 'Settings'.",
              ],
            },
            highlightLabel: { el: "Profile → Settings", en: "Profile → Settings" },
          },
          {
            stepNumber: 2,
            scene: "appletv-quality-2",
            action: {
              el: "Βάλε «Remote Streaming Quality» σε Maximum",
              en: "Set 'Remote Streaming Quality' to Maximum",
            },
            details: {
              el: [
                "Στις ρυθμίσεις «Video Quality», βάλε το «Remote Streaming Quality» σε «Maximum».",
                "Βάλε και το «Local Network Streaming» σε «Maximum», κλείσε το «Auto Adjust Quality» (Off) και ενεργοποίησε το «Play Smaller Videos at Original Quality».",
              ],
              en: [
                "Under 'Video Quality', set 'Remote Streaming Quality' to 'Maximum'.",
                "Also set 'Local Network Streaming' to 'Maximum', turn 'Auto Adjust Quality' Off, and enable 'Play Smaller Videos at Original Quality'.",
              ],
            },
            highlightLabel: { el: "Remote Streaming: Maximum", en: "Remote Streaming: Maximum" },
          },
        ],
        proTip: {
          el: "Το Apple TV 4K παίζει σχεδόν όλα τα formats Direct Play χωρίς κανένα transcoding.",
          en: "Apple TV 4K has exceptional codec hardware and Direct Plays almost everything.",
        },
      },
      {
        id: "mobile",
        name: { el: "Κινητό / Tablet (iOS & Android)", en: "Mobile / Tablet (iOS & Android)" },
        icon: "mobile",
        deviceType: "mobile",
        remoteTip: {
          el: "Νέο Plex Mobile: Πάτα τη φωτογραφία προφίλ πάνω δεξιά → Settings (γρανάζι)",
          en: "New Plex Mobile: Tap your profile avatar at the top right → Settings (gear)",
        },
        schematicType: "mobile-quality",
        screenshotFilename: "mobile-quality.png",
        steps: [
          {
            stepNumber: 1,
            scene: "mobile-quality-1",
            action: {
              el: "Προφίλ (πάνω δεξιά) → Settings",
              en: "Profile Avatar (Top Right) → Settings",
            },
            details: {
              el: [
                "Άνοιξε την εφαρμογή Plex στο κινητό ή στο tablet.",
                "Πάνω δεξιά στην μπάρα (δίπλα σε Search & Cast), πάτα τη φωτογραφία προφίλ σου.",
                "Στο μενού που ανοίγει, πάτα «Settings» (το γρανάζι).",
              ],
              en: [
                "Open the Plex app on your iPhone, iPad, or Android device.",
                "In the top-right header (next to Search & Cast), tap your profile avatar.",
                "In the User Menu that opens, tap 'Settings' (gear icon).",
              ],
            },
            highlightLabel: { el: "Profile → Settings", en: "Profile → Settings" },
          },
          {
            stepNumber: 2,
            scene: "mobile-quality-2",
            action: {
              el: "Video & Audio → Remote Streaming: Maximum",
              en: "Video & Audio → Remote Streaming: Maximum",
            },
            details: {
              el: [
                "Πάτα «Video & Audio» (ή «Quality»).",
                "Βάλε το «Remote Streaming Quality» σε «Maximum» (ή «Original»).",
                "Κλείσε το «Auto Adjust Quality» (Off) και άσε ανοιχτό το «Play Smaller Videos at Original Quality».",
              ],
              en: [
                "Tap 'Video & Audio' (or 'Quality').",
                "Set 'Remote Streaming Quality' to 'Maximum' (or 'Original').",
                "Turn 'Auto Adjust Quality' Off and leave 'Play Smaller Videos at Original Quality' On.",
              ],
            },
            highlightLabel: { el: "Remote Streaming: Maximum", en: "Remote Streaming: Maximum" },
          },
        ],
        proTip: {
          el: "Αν βλέπεις με δεδομένα κινητής (4G/5G) και θες οικονομία MB, μπορείς να το ρυθμίσεις προσωρινά σε 4–8 Mbps από τις ρυθμίσεις αναπαραγωγής.",
          en: "When watching over cellular data (4G/5G), make sure you have enough data or lower bitrate temporarily from the player.",
        },
      },
      {
        id: "web",
        name: { el: "Υπολογιστής (Web / Desktop)", en: "Web Browser & Desktop App" },
        icon: "web",
        deviceType: "web",
        schematicType: "web-quality",
        screenshotFilename: "web-quality.png",
        steps: [
          {
            stepNumber: 1,
            scene: "web-quality-1",
            action: {
              el: "Πάτα το εικονίδιο Settings (κλειδί) πάνω δεξιά",
              en: "Click Settings (Wrench Icon) in Top Right",
            },
            details: {
              el: [
                "Άνοιξε το app.plex.tv ή την εφαρμογή Plex for Windows / Mac.",
                "Πάνω δεξιά στην μπάρα, πάτα το εικονίδιο ρυθμίσεων (γαλλικό κλειδί 🔧).",
              ],
              en: [
                "Open app.plex.tv or launch the Plex for Windows / Mac desktop app.",
                "In the top-right header bar, click the Settings wrench icon.",
              ],
            },
            highlightLabel: { el: "Settings (Wrench)", en: "Settings (Wrench)" },
          },
          {
            stepNumber: 2,
            scene: "web-quality-2",
            action: {
              el: "Plex Web → Quality → Video Quality: Maximum",
              en: "Plex Web → Quality → Video Quality: Maximum",
            },
            details: {
              el: [
                "Στην αριστερή στήλη, κάτω από το «Plex Web» (ή «Plex Desktop»), πάτα «Quality».",
                "Στο «Internet Streaming», άλλαξε το «Video Quality» σε «Maximum».",
                "Ξετσέκαρε το «Automatically adjust quality», τσέκαρε το «Play smaller videos at original quality» και πάτα «Save Changes».",
              ],
              en: [
                "In the left sidebar under 'Plex Web' (or 'Plex Desktop'), click 'Quality'.",
                "Under 'Internet Streaming', set 'Video Quality' to 'Maximum'.",
                "Uncheck 'Automatically adjust quality', check 'Play smaller videos at original quality', and click 'Save Changes'.",
              ],
            },
            highlightLabel: { el: "Internet Streaming: Maximum", en: "Internet Streaming: Maximum" },
          },
        ],
        proTip: {
          el: "Στον υπολογιστή, η δωρεάν εφαρμογή «Plex for Windows / Mac» παίζει Direct Play ασύγκριτα καλύτερα από Chrome / Edge / Safari.",
          en: "The free dedicated 'Plex for Windows / Mac' app Direct Plays far more codecs than Chrome, Edge, or Safari.",
        },
      },
    ],
  },

  {
    id: "subtitles",
    icon: "captions",
    category: "subtitles",
    badge: { el: "Υπότιτλοι", en: "Subtitles" },
    title: {
      el: "Ελληνικοί Υπότιτλοι & Burn Subtitles",
      en: "Greek Subtitles & Burn-In Fix",
    },
    subtitle: {
      el: "Πώς να διαλέγεις ελληνικούς υπότιτλους SRT και να ρυθμίσεις το Burn Subtitles ώστε να μην κολλάει ποτέ",
      en: "How to pick Greek SRT subtitles and configure Burn Subtitles so playback stays Direct Play",
    },
    summary: {
      el: "Μάθε πώς να ανοίγεις ελληνικούς υπότιτλους SRT ενώ βλέπεις, πώς να αλλάζεις κανάλι ήχου, και τη βασική ρύθμιση «Burn Subtitles = Only Image Formats» που αποτρέπει το άσκοπο transcoding.",
      en: "Learn how to pick Greek SRT subtitles during playback, switch audio tracks, and set 'Burn Subtitles = Only Image Formats' to prevent unnecessary transcoding.",
    },
    whyItHappens: {
      el: "Οι υπότιτλοι εικόνας (PGS/VOBSUB) ή λάθος ρύθμιση Burn Subtitles αναγκάζουν τον server να «κάψει» τους υπότιτλους πάνω στο βίντεο, κάνοντας βαρύ transcoding.",
      en: "Image subtitles (PGS/VOBSUB) or an aggressive Burn Subtitles setting force the server to burn subtitles into the video stream via heavy CPU/GPU transcoding.",
    },
    platforms: [
      {
        id: "tv",
        name: { el: "Smart TV (Samsung / LG / Android / Apple TV)", en: "Smart TV (Samsung / LG / Android / Apple TV)" },
        icon: "tv",
        deviceType: "tv",
        remoteTip: {
          el: "Ενώ παίζει το βίντεο, πάτα OK ή Κάτω Βέλος για τα χειριστήρια → [CC]",
          en: "While playing, press OK or Down Arrow to show controls → [CC]",
        },
        schematicType: "tv-subtitles",
        screenshotFilename: "tv-subtitles.png",
        steps: [
          {
            stepNumber: 1,
            scene: "tv-subtitles-1",
            action: {
              el: "Εμφάνισε τα χειριστήρια → εικονίδιο [CC]",
              en: "Open Playback Controls → [CC] Subtitles",
            },
            details: {
              el: [
                "Όσο παίζει η ταινία ή το επεισόδιο, πάτα OK ή Κάτω Βέλος στο τηλεχειριστήριο.",
                "Πήγαινε στο εικονίδιο Υποτίτλων [CC] (δίπλα στον Ήχο / Audio) και πάτα OK.",
              ],
              en: [
                "While the movie or episode plays, press OK or Down Arrow on your remote.",
                "Highlight the Subtitles [CC] icon (next to the Audio track selector) and press OK.",
              ],
            },
            highlightLabel: { el: "Player Controls → [CC]", en: "Player Controls → [CC]" },
          },
          {
            stepNumber: 2,
            scene: "tv-subtitles-2",
            action: {
              el: "Διάλεξε Ελληνικά (SRT) & έλεγξε τον Ήχο",
              en: "Pick Greek (SRT) & Check Audio Track",
            },
            details: {
              el: [
                "Διάλεξε τον ελληνικό υπότιτλο που γράφει «SRT» ή «External» — παίζει άμεσα Direct Play.",
                "Αν λείπει ελληνικός υπότιτλος, πάτα «Search for Subtitles…» κάτω κάτω ή ζήτα τον από την καρτέλα «Υπότιτλοι» του MorpiceHub.",
                "Από την καρτέλα «Audio» δίπλα, προτίμησε Dolby Digital (EAC3/AC3) ή AAC αν ο ήχος κολλάει σε DTS/TrueHD.",
              ],
              en: [
                "Choose the Greek subtitle labeled 'SRT' or 'External' — it plays immediately via Direct Play.",
                "If no Greek track is listed, choose 'Search for Subtitles…' at the bottom or request Greek subs in MorpiceHub.",
                "In the adjacent 'Audio' tab, pick Dolby Digital (EAC3/AC3) or AAC if lossless audio stutters.",
              ],
            },
            highlightLabel: { el: "Ελληνικά (SRT)", en: "Greek (SRT)" },
          },
          {
            stepNumber: 3,
            scene: "tv-subtitles-3",
            action: {
              el: "Settings → Subtitles → Burn Subtitles: Only Image Formats",
              en: "Settings → Subtitles → Burn Subtitles: Only Image Formats",
            },
            details: {
              el: [
                "Από το κεντρικό μενού του Plex TV, πήγαινε Settings → Subtitles (ή Advanced).",
                "Βάλε το «Burn Subtitles» σε «Only Image Formats» — έτσι οι SRT υπότιτλοι δεν κάνουν ποτέ transcoding!",
              ],
              en: [
                "From the main Plex TV menu, open Settings → Subtitles (or Advanced).",
                "Set 'Burn Subtitles' to 'Only Image Formats' so text SRT subtitles never force server transcoding.",
              ],
            },
            highlightLabel: { el: "Burn Subtitles: Only Image Formats", en: "Burn Subtitles: Only Image Formats" },
          },
        ],
        proTip: {
          el: "Για να ανοίγουν πάντα αυτόματα ελληνικοί υπότιτλοι: Account Settings → Audio & Subtitle Settings → Subtitle Language: Greek & Subtitle Mode: Always Enabled.",
          en: "To auto-select Greek subtitles everywhere: Account Settings → Audio & Subtitles → Preferred Language: Greek, Mode: Always Enabled.",
        },
        watchOut: {
          el: "Απόφυγε υποτίτλους «PGS / VOBSUB» αν βλέπεις κολλήματα. Προτίμησε πάντα «SRT».",
          en: "Avoid 'PGS / VOBSUB' image tracks if playback buffers — always choose 'SRT'.",
        },
      },
      {
        id: "mobile",
        name: { el: "Κινητό / Tablet (iOS & Android)", en: "Mobile / Tablet (iOS & Android)" },
        icon: "mobile",
        deviceType: "mobile",
        remoteTip: {
          el: "Πάτα μία φορά στην οθόνη του βίντεο → εικονίδιο [CC]",
          en: "Tap once on the video screen → [CC] icon",
        },
        schematicType: "mobile-subtitles",
        screenshotFilename: "mobile-subtitles.png",
        steps: [
          {
            stepNumber: 1,
            scene: "mobile-subtitles-1",
            action: {
              el: "Πάτα την οθόνη → εικονίδιο [CC]",
              en: "Tap Video Screen → [CC] Icon",
            },
            details: {
              el: [
                "Όσο παίζει το βίντεο, πάτα μία φορά στην οθόνη για να εμφανιστούν τα χειριστήρια.",
                "Πάτα το εικονίδιο Υποτίτλων [CC] (ή το γρανάζι ρυθμίσεων) κάτω δεξιά.",
              ],
              en: [
                "While the video is playing, tap once on the screen to reveal player controls.",
                "Tap the Subtitles [CC] icon (or gear icon) in the bottom-right corner.",
              ],
            },
            highlightLabel: { el: "Subtitles [CC]", en: "Subtitles [CC]" },
          },
          {
            stepNumber: 2,
            scene: "mobile-subtitles-2",
            action: {
              el: "Διάλεξε Ελληνικά (SRT) ή Search",
              en: "Select Greek (SRT) or Search",
            },
            details: {
              el: [
                "Επίλεξε τον ελληνικό υπότιτλο «Ελληνικά (SRT)» από το κάτω φύλλο.",
                "Αν δεν υπάρχει ελληνικός, πάτα «Search OpenSubtitles…» ή ζήτησέ τον από τον Βοηθό του MorpiceHub.",
              ],
              en: [
                "Pick 'Greek (SRT)' from the bottom sheet.",
                "If none exists, tap 'Search OpenSubtitles…' or ask the MorpiceHub Assistant to generate one.",
              ],
            },
            highlightLabel: { el: "Ελληνικά (SRT)", en: "Greek (SRT)" },
          },
          {
            stepNumber: 3,
            scene: "mobile-subtitles-3",
            action: {
              el: "Settings → Subtitles → Burn: Only Image Formats",
              en: "Settings → Subtitles → Burn: Only Image Formats",
            },
            details: {
              el: [
                "Από το Προφίλ σου πάνω δεξιά → Settings → Subtitles.",
                "Βάλε το «Burn Subtitles» σε «Only Image Formats» για 100% Direct Play.",
              ],
              en: [
                "From your top-right Profile avatar → Settings → Subtitles.",
                "Set 'Burn Subtitles' to 'Only Image Formats' for smooth Direct Play.",
              ],
            },
            highlightLabel: { el: "Burn Subtitles: Only Image Formats", en: "Burn Subtitles: Only Image Formats" },
          },
        ],
        proTip: {
          el: "Αν οι υπότιτλοι τρέχουν λίγο μπροστά ή πίσω, ρύθμισε το «Subtitle Offset» μέσα από το μενού υποτίτλων.",
          en: "If subtitles drift slightly early or late, adjust 'Subtitle Offset' right inside the subtitles sheet.",
        },
      },
      {
        id: "web",
        name: { el: "Υπολογιστής (Web / Desktop)", en: "Web Browser & Desktop App" },
        icon: "web",
        deviceType: "web",
        schematicType: "web-subtitles",
        screenshotFilename: "web-subtitles.png",
        steps: [
          {
            stepNumber: 1,
            scene: "web-subtitles-1",
            action: {
              el: "Πάτα [CC] στη μπάρα του player → Ελληνικά (SRT)",
              en: "Click [CC] in Player Bar → Greek (SRT)",
            },
            details: {
              el: [
                "Κούνα το ποντίκι όσο παίζει το βίντεο και πάτα το εικονίδιο [CC] κάτω δεξιά.",
                "Επίλεξε «Ελληνικά (SRT)» (ή «More…» για αναζήτηση).",
              ],
              en: [
                "Move your mouse during playback and click the [CC] icon in the bottom-right control bar.",
                "Select 'Greek (SRT)' (or 'More…' to search OpenSubtitles).",
              ],
            },
            highlightLabel: { el: "[CC] → Ελληνικά (SRT)", en: "[CC] → Greek (SRT)" },
          },
          {
            stepNumber: 2,
            scene: "web-subtitles-2",
            action: {
              el: "Settings → Player → Burn Subtitles: Only Image Formats",
              en: "Settings → Player → Burn Subtitles: Only Image Formats",
            },
            details: {
              el: [
                "Πάτα το εικονίδιο Settings (κλειδί) πάνω δεξιά → στην αριστερή στήλη διάλεξε «Player».",
                "Άλλαξε το «Burn Subtitles» σε «Only Image Formats» και πάτα «Save Changes».",
              ],
              en: [
                "Click Settings (wrench) in the top right → select 'Player' under Plex Web / Desktop.",
                "Set 'Burn Subtitles' to 'Only Image Formats' and click 'Save Changes'.",
              ],
            },
            highlightLabel: { el: "Burn Subtitles: Only Image Formats", en: "Burn Subtitles: Only Image Formats" },
          },
        ],
      },
    ],
  },

  {
    id: "pin-libraries",
    icon: "pin",
    category: "setup",
    badge: { el: "Βιβλιοθήκες", en: "Libraries" },
    title: {
      el: "Βάλε τις Βιβλιοθήκες στα Αγαπημένα",
      en: "Favorite & Pin the Morpice Libraries",
    },
    subtitle: {
      el: "Μην ψάχνεις κάθε φορά — βάλε Ταινίες & Σειρές του Morpice στα Αγαπημένα / Sidebar για άμεση πρόσβαση",
      en: "Stop digging through menus — favorite or pin Morpice Movies & TV Shows so they are always one tap away",
    },
    summary: {
      el: "Το Plex δείχνει πρώτα τις δικές του δωρεάν ταινίες. Στο νέο Plex Mobile προσθέτεις τις βιβλιοθήκες του Morpice στα Αγαπημένα (καρδούλα ♥), ενώ σε TV & Desktop τις καρφιτσώνεις (Pin) στο πλαϊνό μενού!",
      en: "Plex shows its own ad-supported catalog first. In the new Plex Mobile app you favorite Morpice libraries with a heart (♥), and on TV & Desktop you pin them to the sidebar!",
    },
    whyItHappens: {
      el: "Το Plex προωθεί από προεπιλογή τις δικές του δωρεάν υπηρεσίες (Live TV & On Demand) στους νέους λογαριασμούς.",
      en: "Plex promotes its own ad-supported Live TV & On Demand sections by default for new accounts.",
    },
    platforms: [
      {
        id: "mobile",
        name: { el: "Κινητό / Tablet (Νέο Plex App)", en: "Mobile / Tablet (New Plex App)" },
        icon: "mobile",
        deviceType: "mobile",
        remoteTip: {
          el: "Κράτα πατημένη την καρτέλα «Libraries» κάτω για να ανοίξουν αμέσως τα αγαπημένα σου!",
          en: "Tip: Long-press the 'Libraries' bottom tab anytime to jump straight to your favorites!",
        },
        schematicType: "mobile-pin",
        screenshotFilename: "mobile-pin.png",
        steps: [
          {
            stepNumber: 1,
            scene: "mobile-pin-1",
            action: {
              el: "Πάτα «Libraries» στην κάτω μπάρα",
              en: "Tap 'Libraries' in the Bottom Bar",
            },
            details: {
              el: [
                "Στη νέα εφαρμογή Plex (iOS & Android) δεν υπάρχει πια πλαϊνό μενού — η πλοήγηση είναι στην κάτω μπάρα.",
                "Πάτα την καρτέλα «Libraries» (δίπλα στο Home).",
              ],
              en: [
                "In the redesigned Plex mobile app (iOS & Android), the old sidebar is replaced by a bottom navigation bar.",
                "Tap the 'Libraries' tab right next to Home.",
              ],
            },
            highlightLabel: { el: "Bottom Nav → Libraries", en: "Bottom Nav → Libraries" },
          },
          {
            stepNumber: 2,
            scene: "mobile-pin-2",
            action: {
              el: "Πάτα την καρδούλα (♥) σε Ταινίες & Σειρές",
              en: "Tap the Heart (♥) on Movies & TV Shows",
            },
            details: {
              el: [
                "Πάτα τον επιλογέα βιβλιοθηκών πάνω αριστερά (ή «All Libraries») για να δεις τον MorpiceServer.",
                "Πάτα την καρδούλα (♥) δίπλα σε «Ταινίες» και «Σειρές» για να γίνουν Αγαπημένα.",
                "Τα αγαπημένα εμφανίζονται πλέον αυτόματα στην Αρχική (Home) και συγχρονίζονται με τον λογαριασμό σου!",
              ],
              en: [
                "Tap the library picker at top-left (or 'All Libraries') to view MorpiceServer.",
                "Tap the heart icon (♥) next to 'Movies' and 'TV Shows' to favorite them.",
                "Favorited libraries immediately populate your Home screen and sync across your Plex account!",
              ],
            },
            highlightLabel: { el: "Αγαπημένα (♥)", en: "Favorite (♥)" },
          },
        ],
        proTip: {
          el: "Κράτα πατημένη την καρτέλα «Libraries» στην κάτω μπάρα: ανοίγει αμέσως το γρήγορο μενού με τις αγαπημένες σου βιβλιοθήκες!",
          en: "Press and hold the 'Libraries' tab in the bottom bar to pull up your favorite libraries instantly!",
        },
      },
      {
        id: "tv",
        name: { el: "Smart TV (Samsung / LG / Android / PS5)", en: "Smart TV (Samsung / LG / Android / PS5)" },
        icon: "tv",
        deviceType: "tv",
        remoteTip: {
          el: "Πήγαινε αριστερά στο πλαϊνό μενού και κατέβα στο «More >»",
          en: "Press Left to open the side rail and scroll down to 'More >'",
        },
        schematicType: "tv-pin",
        screenshotFilename: "tv-pin.png",
        steps: [
          {
            stepNumber: 1,
            scene: "tv-pin-1",
            action: {
              el: "Αριστερό μενού → «More >»",
              en: "Left Rail → 'More >'",
            },
            details: {
              el: [
                "Στην αρχική της τηλεόρασης, πάτα το αριστερό βέλος για να ανοίξει η πλαϊνή μπάρα.",
                "Κατέβα μέχρι το «More >» (Περισσότερα) και πάτα OK.",
              ],
              en: [
                "On your TV home screen, press Left to open the left navigation rail.",
                "Scroll down to 'More >' and press OK.",
              ],
            },
            highlightLabel: { el: "More >", en: "More >" },
          },
          {
            stepNumber: 2,
            scene: "tv-pin-2",
            action: {
              el: "Βρες τον MorpiceServer → ⋮ → «Pin to Sidebar»",
              en: "Locate MorpiceServer → ⋮ → 'Pin to Sidebar'",
            },
            details: {
              el: [
                "Κάτω από τον «MorpiceServer» θα δεις τις βιβλιοθήκες «Ταινίες» και «Σειρές».",
                "Πάτα το εικονίδιο με τις τρεις τελείες (⋮) δίπλα στην καθεμία και διάλεξε «Pin to Sidebar».",
              ],
              en: [
                "Under 'MorpiceServer' you will see 'Movies' and 'TV Shows'.",
                "Select the three-dots menu (⋮) next to each library and choose 'Pin to Sidebar'.",
              ],
            },
            highlightLabel: { el: "⋮ → Pin to Sidebar", en: "⋮ → Pin to Sidebar" },
          },
          {
            stepNumber: 3,
            scene: "tv-pin-3",
            action: {
              el: "Έτοιμο! Μόνιμα στην Αρχική σου",
              en: "Done! Pinned Permanently on Home",
            },
            details: {
              el: [
                "Οι Ταινίες και οι Σειρές του Morpice εμφανίζονται πλέον μόνιμα πάνω πάνω στο αριστερό μενού και στην αρχική σου οθόνη.",
              ],
              en: [
                "Morpice Movies and TV Shows now stay pinned at the top of your sidebar and on your Home screen.",
              ],
            },
            highlightLabel: { el: "Pinned!", en: "Pinned!" },
          },
        ],
        proTip: {
          el: "Μπορείς από τις τρεις τελείες (⋮) να κάνεις «Unpin» τα δωρεάν Plex Movies & TV / Live TV για απόλυτα καθαρή αρχική οθόνη.",
          en: "You can also Unpin Plex's ad-supported Movies & TV / Live TV from their ⋮ menu to keep your Home screen clutter-free.",
        },
      },
      {
        id: "web",
        name: { el: "Υπολογιστής (Web / Desktop)", en: "Web Browser & Desktop App" },
        icon: "web",
        deviceType: "web",
        schematicType: "web-pin",
        screenshotFilename: "web-pin.png",
        steps: [
          {
            stepNumber: 1,
            scene: "web-pin-1",
            action: {
              el: "Αριστερή στήλη → More > → ⋮ → Pin",
              en: "Left Sidebar → More > → ⋮ → Pin",
            },
            details: {
              el: [
                "Στο app.plex.tv ή στο Plex Desktop, πάτα «More >» κάτω στην αριστερή στήλη.",
                "Κάτω από τον MorpiceServer, πέρνα το ποντίκι πάνω από «Ταινίες» / «Σειρές», πάτα τις τρεις τελείες (⋮) και διάλεξε «Pin».",
              ],
              en: [
                "On app.plex.tv or Plex Desktop, click 'More >' in the left sidebar.",
                "Under MorpiceServer, hover over 'Movies' / 'TV Shows', click the three dots (⋮), and choose 'Pin'.",
              ],
            },
            highlightLabel: { el: "More > → ⋮ → Pin", en: "More > → ⋮ → Pin" },
          },
        ],
      },
    ],
  },

  {
    id: "getting-started",
    icon: "rocket",
    category: "setup",
    badge: { el: "Νέος Χρήστης", en: "New User" },
    title: {
      el: "Ξεκινώντας με το Plex",
      en: "Getting Started with Plex",
    },
    subtitle: {
      el: "Δέξου την πρόσκληση, κατέβασε την εφαρμογή και συνδέσου σε λιγότερο από 3 λεπτά",
      en: "Accept your invite, install Plex, and start watching in less than 3 minutes",
    },
    summary: {
      el: "Έλαβες πρόσκληση για τον server Morpice; Ακολούθησε αυτά τα 3 απλά βήματα για να φτιάξεις τον δωρεάν λογαριασμό σου, να βάλεις το Plex σε κάθε συσκευή και να δεις όλη τη συλλογή.",
      en: "Received an invitation to Morpice? Follow these 3 simple steps to set up your free Plex account, install the app on any device, and start watching.",
    },
    whyItHappens: {
      el: "Δεν χρειάζεται ποτέ να πληρώσεις συνδρομή Plex Pass. Η πρόσβαση στον server είναι εντελώς δωρεάν για τους προσκεκλημένους.",
      en: "You never need a paid Plex Pass subscription. Access to Morpice is completely free for invited users.",
    },
    platforms: [
      {
        id: "tv",
        name: { el: "Τηλεόραση & Όλες οι Συσκευές", en: "TV & All Devices" },
        icon: "tv",
        deviceType: "tv",
        remoteTip: {
          el: "Στην τηλεόραση εμφανίζεται 4ψήφιος κωδικός για σύνδεση σε 5 δευτερόλεπτα από το plex.tv/link",
          en: "Your TV displays a 4-character code to link in 5 seconds via plex.tv/link",
        },
        schematicType: "account-invite",
        screenshotFilename: "getting-started.png",
        steps: [
          {
            stepNumber: 1,
            scene: "invite-1",
            action: {
              el: "Αποδοχή της Πρόσκλησης (Invite Email)",
              en: "Accept the Server Invitation",
            },
            details: {
              el: [
                "Άνοιξε το email σου και βρες το μήνυμα από το Plex («Morpice shared libraries with you»).",
                "Πάτα το χρυσό κουμπί «Accept Invitation».",
                "Αν δεν έχεις λογαριασμό, κάνε δωρεάν εγγραφή με το email σου (χωρίς Plex Pass).",
              ],
              en: [
                "Check your email for an invitation from Plex ('Morpice shared libraries with you').",
                "Click the gold 'Accept Invitation' button.",
                "If you don't have a Plex account yet, sign up for free with that email (no Plex Pass needed).",
              ],
            },
            highlightLabel: { el: "Accept Invitation", en: "Accept Invitation" },
          },
          {
            stepNumber: 2,
            scene: "invite-2",
            action: {
              el: "Κατέβασε τη δωρεάν Εφαρμογή Plex",
              en: "Install the Free Plex App",
            },
            details: {
              el: [
                "Στην τηλεόραση (Samsung, LG, Android TV, Apple TV, PS5): ψάξε «Plex» στο store και κάνε εγκατάσταση.",
                "Στο κινητό (App Store / Google Play) ή στον υπολογιστή (Windows / Mac): κατέβασε το «Plex».",
              ],
              en: [
                "On your Smart TV (Samsung, LG, Android TV, Apple TV, PS5): search 'Plex' in the app store and install.",
                "On your phone (App Store / Google Play) or PC/Mac: install the 'Plex' app.",
              ],
            },
            highlightLabel: { el: "Plex App (Free)", en: "Plex App (Free)" },
          },
          {
            stepNumber: 3,
            scene: "invite-3",
            action: {
              el: "Συνδέσου μέσω plex.tv/link",
              en: "Link Your Device via plex.tv/link",
            },
            details: {
              el: [
                "Άνοιξε την εφαρμογή στην τηλεόραση και πάτα «Sign In».",
                "Θα εμφανιστεί ένας 4ψήφιος κωδικός. Άνοιξε στο κινητό το plex.tv/link και πληκτρολόγησέ τον.",
                "Σε λίγα δευτερόλεπτα η τηλεόρασή σου συνδέεται αυτόματα!",
              ],
              en: [
                "Open the TV app and select 'Sign In'.",
                "A 4-character code appears on screen. Open plex.tv/link on your phone or computer and type it in.",
                "Within seconds, your TV signs in automatically!",
              ],
            },
            highlightLabel: { el: "plex.tv/link", en: "plex.tv/link" },
          },
        ],
        proTip: {
          el: "Αμέσως μετά τη σύνδεση, δες τους οδηγούς «Αγαπημένες Βιβλιοθήκες» και «Ποιότητα Εικόνας (Maximum)» — παίρνει 1 λεπτό!",
          en: "Right after signing in, follow 'Favorite Libraries' and 'Video Quality (Maximum)' — it takes 1 minute!",
        },
      },
    ],
  },

  {
    id: "request-content",
    icon: "plus",
    category: "requests",
    badge: { el: "Αιτήματα", en: "Requests" },
    title: {
      el: "Πώς να Ζητήσεις Ταινία ή Σειρά",
      en: "Request Movies & TV Shows",
    },
    subtitle: {
      el: "Πρόσθεσέ το στο Watchlist του Plex ή ζήτησέ το κατευθείαν από τον Βοηθό",
      en: "Add it to your Plex Watchlist or ask the Assistant directly to download it",
    },
    summary: {
      el: "Δεν χρειάζεται να στέλνεις μηνύματα. Ο server ελέγχει αυτόματα το Plex Watchlist σου και κατεβάζει την ταινία ή τη σειρά σε κορυφαία ποιότητα, ή μπορείς να το ζητήσεις απευθείας από τον Βοηθό στο MorpiceHub!",
      en: "No need to send manual messages. The server syncs your Plex Watchlist automatically and downloads requested titles in top quality, or you can ask the MorpiceHub Assistant right here!",
    },
    whyItHappens: {
      el: "Το σύστημα αυτοματισμού (Pulsarr / Radarr / Sonarr) διαβάζει το Watchlist σου ανά λίγα λεπτά και ξεκινά αυτόματα τη λήψη.",
      en: "Our automation stack syncs your Plex Watchlist every few minutes and starts the download automatically.",
    },
    platforms: [
      {
        id: "tv",
        name: { el: "Μέσω Plex Watchlist (Κινητό / TV / Web)", en: "Via Plex Watchlist (Mobile / TV / Web)" },
        icon: "tv",
        deviceType: "tv",
        remoteTip: {
          el: "Κάνε Search σε όλο το Plex (Discover) και πάτα το εικονίδιο σελιδοδείκτη «Add to Watchlist»",
          en: "Search across all of Plex (Discover) and select the 'Add to Watchlist' bookmark icon",
        },
        schematicType: "watchlist",
        screenshotFilename: "watchlist.png",
        steps: [
          {
            stepNumber: 1,
            scene: "watchlist-1",
            action: {
              el: "Κάνε Search στο Plex (Discover)",
              en: "Search for Any Title in Plex (Discover)",
            },
            details: {
              el: [
                "Πάτα το εικονίδιο αναζήτησης (μεγεθυντικός φακός) στην εφαρμογή Plex (κινητό, τηλεόραση ή web).",
                "Πληκτρολόγησε τον τίτλο της ταινίας ή της σειράς.",
                "Ακόμα κι αν δεν υπάρχει στον server, το Plex Discover θα την εμφανίσει κανονικά στα αποτελέσματα.",
              ],
              en: [
                "Tap the Search icon (magnifying glass) in Plex on your phone, TV, or computer.",
                "Type the title of the movie or TV series.",
                "Even if it isn't on the server yet, Plex Discover will show it in the results.",
              ],
            },
            highlightLabel: { el: "Plex Global Search", en: "Plex Global Search" },
          },
          {
            stepNumber: 2,
            scene: "watchlist-2",
            action: {
              el: "Πάτα «Add to Watchlist» (Σελιδοδείκτης)",
              en: "Tap 'Add to Watchlist' (Bookmark)",
            },
            details: {
              el: [
                "Στη σελίδα της ταινίας ή σειράς, πάτα το κουμπί «Add to Watchlist» (εικονίδιο σελιδοδείκτη).",
                "Αυτό ήταν! Μέσα σε λίγα λεπτά ο server ξεκινά αυτόματα τη λήψη και θα πάρεις ειδοποίηση μόλις είναι έτοιμο.",
              ],
              en: [
                "On the title page, click the 'Add to Watchlist' bookmark button.",
                "That's it! Within a few minutes the server starts downloading it automatically and notifies you when ready.",
              ],
            },
            highlightLabel: { el: "Add to Watchlist", en: "Add to Watchlist" },
          },
        ],
        proTip: {
          el: "Μπορείς ανά πάσα στιγμή να ρωτήσεις τον Βοηθό: «Σε τι κατάσταση είναι το αίτημά μου;» για ζωντανή πρόοδο!",
          en: "Ask the Assistant anytime: 'What is the status of my request?' to see live download progress!",
        },
      },
      {
        id: "mobile",
        name: { el: "Μέσω του Βοηθού MorpiceHub", en: "Via MorpiceHub Assistant" },
        icon: "mobile",
        deviceType: "mobile",
        schematicType: "watchlist",
        screenshotFilename: "assistant-request.png",
        steps: [
          {
            stepNumber: 1,
            scene: "assistant-request-1",
            action: {
              el: "Γράψε στον Βοηθό τι ψάχνεις",
              en: "Tell the Assistant What You Want",
            },
            details: {
              el: [
                "Στην καρτέλα «Βοηθός», γράψε π.χ.: «Μπορείς να φέρεις το Dune 2;»",
                "Ο βοηθός θα σου δείξει κάρτα επιβεβαίωσης με την αφίσα της ταινίας ή σειράς.",
                "Πάτα «Προσθήκη στο Watchlist» και το αίτημα ξεκινάει αμέσως!",
              ],
              en: [
                "On the Assistant tab, simply type e.g.: 'Can you add Dune Part Two?'",
                "The assistant finds the exact title and displays a confirmation card with the poster.",
                "Tap 'Add to Watchlist' and your request starts immediately!",
              ],
            },
            highlightLabel: { el: "MorpiceHub Assistant", en: "MorpiceHub Assistant" },
          },
        ],
      },
    ],
  },
];

import type { LocalizedGuideContent } from "../guidesTypes";

const guideContent: LocalizedGuideContent = {
  "id": "playback-quality",
  "lang": "en",
  "summary": "By default, Plex caps video quality at 720p / 2 Mbps on remote connections. Setting it to 'Maximum / Original' and turning off Auto Adjust Quality lets your device Direct Play without server strain.",
  "whyItHappens": "When quality is restricted, the server is forced to transcode the video in real-time. If the hardware can't keep up, the picture softens or pauses to buffer.",
  "platforms": [
    {
      "id": "tv",
      "steps": [
        {
          "stepNumber": 1,
          "scene": "tv-quality-1",
          "action": "Open Settings in the Plex TV App",
          "details": [
            "On the Plex home screen, press Left to expand the left navigation rail.",
            "Scroll to the bottom and select the gear icon 'Settings' (on some TVs it is under your profile name at the top right)."
          ],
          "highlightLabel": "Settings (Gear)"
        },
        {
          "stepNumber": 2,
          "scene": "tv-quality-2",
          "action": "Open 'Video Quality' → 'Remote Streaming'",
          "details": [
            "In the left settings rail, choose 'Video Quality' (older versions: 'Video').",
            "Turn 'Auto Adjust Quality' Off and enable 'Play smaller videos at original quality' (On).",
            "Then select 'Remote Streaming'."
          ],
          "highlightLabel": "Video Quality → Remote Streaming"
        },
        {
          "stepNumber": 3,
          "scene": "tv-quality-3",
          "action": "Select 'Maximum' (or 'Original')",
          "details": [
            "Press OK on your remote and select 'Maximum' or 'Original'.",
            "If there is a separate 'Home Streaming' option, set it to 'Maximum' as well."
          ],
          "highlightLabel": "Remote Streaming: Maximum"
        }
      ],
      "proTip": "Repeat this once per TV device in your home — Plex stores quality settings per device.",
      "watchOut": "Newer TV apps may show 'Quality Suggestions'. When enabled, it replaces manual caps with 'Maximum Remote Quality' — leave that set to Unlimited / Maximum."
    },
    {
      "id": "apple-tv",
      "steps": [
        {
          "stepNumber": 1,
          "scene": "appletv-quality-1",
          "action": "Top Bar → Profile Avatar → Settings",
          "details": [
            "On the Apple TV Plex home screen, swipe up to reach the top bar.",
            "Select your circular profile avatar on the right, then open 'Settings'."
          ],
          "highlightLabel": "Profile → Settings"
        },
        {
          "stepNumber": 2,
          "scene": "appletv-quality-2",
          "action": "Set 'Remote Streaming Quality' to Maximum",
          "details": [
            "Under 'Video Quality', set 'Remote Streaming Quality' to 'Maximum'.",
            "Also set 'Local Network Streaming' to 'Maximum', turn 'Auto Adjust Quality' Off, and enable 'Play Smaller Videos at Original Quality'."
          ],
          "highlightLabel": "Remote Streaming: Maximum"
        }
      ],
      "proTip": "Apple TV 4K has exceptional codec hardware and Direct Plays almost everything."
    },
    {
      "id": "mobile",
      "steps": [
        {
          "stepNumber": 1,
          "scene": "mobile-quality-1",
          "action": "Profile Avatar (Top Right) → Settings",
          "details": [
            "Open the Plex app on your iPhone, iPad, or Android device.",
            "In the top-right header (next to Search & Cast), tap your profile avatar.",
            "In the User Menu that opens, tap 'Settings' (gear icon)."
          ],
          "highlightLabel": "Profile → Settings"
        },
        {
          "stepNumber": 2,
          "scene": "mobile-quality-2",
          "action": "Video & Audio → Remote Streaming: Maximum",
          "details": [
            "Tap 'Video & Audio' (or 'Quality').",
            "Set 'Remote Streaming Quality' to 'Maximum' (or 'Original').",
            "Turn 'Auto Adjust Quality' Off and leave 'Play Smaller Videos at Original Quality' On."
          ],
          "highlightLabel": "Remote Streaming: Maximum"
        }
      ],
      "proTip": "When watching over cellular data (4G/5G), make sure you have enough data or lower bitrate temporarily from the player."
    },
    {
      "id": "web",
      "steps": [
        {
          "stepNumber": 1,
          "scene": "web-quality-1",
          "action": "Click Settings (Wrench Icon) in Top Right",
          "details": [
            "Open app.plex.tv or launch the Plex for Windows / Mac desktop app.",
            "In the top-right header bar, click the Settings wrench icon."
          ],
          "highlightLabel": "Settings (Wrench)"
        },
        {
          "stepNumber": 2,
          "scene": "web-quality-2",
          "action": "Plex Web → Quality → Video Quality: Maximum",
          "details": [
            "In the left sidebar under 'Plex Web' (or 'Plex Desktop'), click 'Quality'.",
            "Under 'Internet Streaming', set 'Video Quality' to 'Maximum'.",
            "Uncheck 'Automatically adjust quality', check 'Play smaller videos at original quality', and click 'Save Changes'."
          ],
          "highlightLabel": "Internet Streaming: Maximum"
        }
      ],
      "proTip": "The free dedicated 'Plex for Windows / Mac' app Direct Plays far more codecs than Chrome, Edge, or Safari."
    }
  ]
};

export default guideContent;

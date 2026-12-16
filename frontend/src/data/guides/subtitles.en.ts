import type { LocalizedGuideContent } from "../guidesTypes";

const guideContent: LocalizedGuideContent = {
  "id": "subtitles",
  "lang": "en",
  "summary": "Learn how to pick Greek SRT subtitles during playback, switch audio tracks, and set 'Burn Subtitles = Only Image Formats' to prevent unnecessary transcoding.",
  "whyItHappens": "Image subtitles (PGS/VOBSUB) or an aggressive Burn Subtitles setting force the server to burn subtitles into the video stream via heavy CPU/GPU transcoding.",
  "platforms": [
    {
      "id": "tv",
      "steps": [
        {
          "stepNumber": 1,
          "scene": "tv-subtitles-1",
          "action": "Open Playback Controls → [CC] Subtitles",
          "details": [
            "While the movie or episode plays, press OK or Down Arrow on your remote.",
            "Highlight the Subtitles [CC] icon (next to the Audio track selector) and press OK."
          ],
          "highlightLabel": "Player Controls → [CC]"
        },
        {
          "stepNumber": 2,
          "scene": "tv-subtitles-2",
          "action": "Pick Greek (SRT) & Check Audio Track",
          "details": [
            "Choose the Greek subtitle labeled 'SRT' or 'External' — it plays immediately via Direct Play.",
            "If no Greek track is listed, choose 'Search for Subtitles…' at the bottom or request Greek subs in MorpiceHub.",
            "In the adjacent 'Audio' tab, pick Dolby Digital (EAC3/AC3) or AAC if lossless audio stutters."
          ],
          "highlightLabel": "Greek (SRT)"
        },
        {
          "stepNumber": 3,
          "scene": "tv-subtitles-3",
          "action": "Settings → Subtitles → Burn Subtitles: Only Image Formats",
          "details": [
            "From the main Plex TV menu, open Settings → Subtitles (or Advanced).",
            "Set 'Burn Subtitles' to 'Only Image Formats' so text SRT subtitles never force server transcoding."
          ],
          "highlightLabel": "Burn Subtitles: Only Image Formats"
        }
      ],
      "proTip": "To auto-select Greek subtitles everywhere: Account Settings → Audio & Subtitles → Preferred Language: Greek, Mode: Always Enabled.",
      "watchOut": "Avoid 'PGS / VOBSUB' image tracks if playback buffers — always choose 'SRT'."
    },
    {
      "id": "mobile",
      "steps": [
        {
          "stepNumber": 1,
          "scene": "mobile-subtitles-1",
          "action": "Tap Video Screen → [CC] Icon",
          "details": [
            "While the video is playing, tap once on the screen to reveal player controls.",
            "Tap the Subtitles [CC] icon (or gear icon) in the bottom-right corner."
          ],
          "highlightLabel": "Subtitles [CC]"
        },
        {
          "stepNumber": 2,
          "scene": "mobile-subtitles-2",
          "action": "Select Greek (SRT) or Search",
          "details": [
            "Pick 'Greek (SRT)' from the bottom sheet.",
            "If none exists, tap 'Search OpenSubtitles…' or ask the MorpiceHub Assistant to generate one."
          ],
          "highlightLabel": "Greek (SRT)"
        },
        {
          "stepNumber": 3,
          "scene": "mobile-subtitles-3",
          "action": "Settings → Subtitles → Burn: Only Image Formats",
          "details": [
            "From your top-right Profile avatar → Settings → Subtitles.",
            "Set 'Burn Subtitles' to 'Only Image Formats' for smooth Direct Play."
          ],
          "highlightLabel": "Burn Subtitles: Only Image Formats"
        }
      ],
      "proTip": "If subtitles drift slightly early or late, adjust 'Subtitle Offset' right inside the subtitles sheet."
    },
    {
      "id": "web",
      "steps": [
        {
          "stepNumber": 1,
          "scene": "web-subtitles-1",
          "action": "Click [CC] in Player Bar → Greek (SRT)",
          "details": [
            "Move your mouse during playback and click the [CC] icon in the bottom-right control bar.",
            "Select 'Greek (SRT)' (or 'More…' to search OpenSubtitles)."
          ],
          "highlightLabel": "[CC] → Greek (SRT)"
        },
        {
          "stepNumber": 2,
          "scene": "web-subtitles-2",
          "action": "Settings → Player → Burn Subtitles: Only Image Formats",
          "details": [
            "Click Settings (wrench) in the top right → select 'Player' under Plex Web / Desktop.",
            "Set 'Burn Subtitles' to 'Only Image Formats' and click 'Save Changes'."
          ],
          "highlightLabel": "Burn Subtitles: Only Image Formats"
        }
      ]
    }
  ]
};

export default guideContent;

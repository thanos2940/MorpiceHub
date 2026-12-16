import type { LocalizedGuideContent } from "../guidesTypes";

const guideContent: LocalizedGuideContent = {
  "id": "pin-libraries",
  "lang": "en",
  "summary": "Plex shows its own ad-supported catalog first. In the new Plex Mobile app you favorite Morpice libraries with a heart (♥), and on TV & Desktop you pin them to the sidebar!",
  "whyItHappens": "Plex promotes its own ad-supported Live TV & On Demand sections by default for new accounts.",
  "platforms": [
    {
      "id": "mobile",
      "steps": [
        {
          "stepNumber": 1,
          "scene": "mobile-pin-1",
          "action": "Tap 'Libraries' in the Bottom Bar",
          "details": [
            "In the redesigned Plex mobile app (iOS & Android), the old sidebar is replaced by a bottom navigation bar.",
            "Tap the 'Libraries' tab right next to Home."
          ],
          "highlightLabel": "Bottom Nav → Libraries"
        },
        {
          "stepNumber": 2,
          "scene": "mobile-pin-2",
          "action": "Tap the Heart (♥) on Movies & TV Shows",
          "details": [
            "Tap the library picker at top-left (or 'All Libraries') to view MorpiceServer.",
            "Tap the heart icon (♥) next to 'Movies' and 'TV Shows' to favorite them.",
            "Favorited libraries immediately populate your Home screen and sync across your Plex account!"
          ],
          "highlightLabel": "Favorite (♥)"
        }
      ],
      "proTip": "Press and hold the 'Libraries' tab in the bottom bar to pull up your favorite libraries instantly!"
    },
    {
      "id": "tv",
      "steps": [
        {
          "stepNumber": 1,
          "scene": "tv-pin-1",
          "action": "Left Rail → 'More >'",
          "details": [
            "On your TV home screen, press Left to open the left navigation rail.",
            "Scroll down to 'More >' and press OK."
          ],
          "highlightLabel": "More >"
        },
        {
          "stepNumber": 2,
          "scene": "tv-pin-2",
          "action": "Locate MorpiceServer → ⋮ → 'Pin to Sidebar'",
          "details": [
            "Under 'MorpiceServer' you will see 'Movies' and 'TV Shows'.",
            "Select the three-dots menu (⋮) next to each library and choose 'Pin to Sidebar'."
          ],
          "highlightLabel": "⋮ → Pin to Sidebar"
        },
        {
          "stepNumber": 3,
          "scene": "tv-pin-3",
          "action": "Done! Pinned Permanently on Home",
          "details": [
            "Morpice Movies and TV Shows now stay pinned at the top of your sidebar and on your Home screen."
          ],
          "highlightLabel": "Pinned!"
        }
      ],
      "proTip": "You can also Unpin Plex's ad-supported Movies & TV / Live TV from their ⋮ menu to keep your Home screen clutter-free."
    },
    {
      "id": "web",
      "steps": [
        {
          "stepNumber": 1,
          "scene": "web-pin-1",
          "action": "Left Sidebar → More > → ⋮ → Pin",
          "details": [
            "On app.plex.tv or Plex Desktop, click 'More >' in the left sidebar.",
            "Under MorpiceServer, hover over 'Movies' / 'TV Shows', click the three dots (⋮), and choose 'Pin'."
          ],
          "highlightLabel": "More > → ⋮ → Pin"
        }
      ]
    }
  ]
};

export default guideContent;

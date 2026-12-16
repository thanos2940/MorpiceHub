import type { LocalizedGuideContent } from "../guidesTypes";

const guideContent: LocalizedGuideContent = {
  "id": "getting-started",
  "lang": "en",
  "summary": "Received an invitation to Morpice? Follow these 3 simple steps to set up your free Plex account, install the app on any device, and start watching.",
  "whyItHappens": "You never need a paid Plex Pass subscription. Access to Morpice is completely free for invited users.",
  "platforms": [
    {
      "id": "tv",
      "steps": [
        {
          "stepNumber": 1,
          "scene": "invite-1",
          "action": "Accept the Server Invitation",
          "details": [
            "Check your email for an invitation from Plex ('Morpice shared libraries with you').",
            "Click the gold 'Accept Invitation' button.",
            "If you don't have a Plex account yet, sign up for free with that email (no Plex Pass needed)."
          ],
          "highlightLabel": "Accept Invitation"
        },
        {
          "stepNumber": 2,
          "scene": "invite-2",
          "action": "Install the Free Plex App",
          "details": [
            "On your Smart TV (Samsung, LG, Android TV, Apple TV, PS5): search 'Plex' in the app store and install.",
            "On your phone (App Store / Google Play) or PC/Mac: install the 'Plex' app."
          ],
          "highlightLabel": "Plex App (Free)"
        },
        {
          "stepNumber": 3,
          "scene": "invite-3",
          "action": "Link Your Device via plex.tv/link",
          "details": [
            "Open the TV app and select 'Sign In'.",
            "A 4-character code appears on screen. Open plex.tv/link on your phone or computer and type it in.",
            "Within seconds, your TV signs in automatically!"
          ],
          "highlightLabel": "plex.tv/link"
        }
      ],
      "proTip": "Right after signing in, follow 'Favorite Libraries' and 'Video Quality (Maximum)' — it takes 1 minute!"
    }
  ]
};

export default guideContent;

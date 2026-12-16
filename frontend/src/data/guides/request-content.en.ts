import type { LocalizedGuideContent } from "../guidesTypes";

const guideContent: LocalizedGuideContent = {
  "id": "request-content",
  "lang": "en",
  "summary": "No need to send manual messages. The server syncs your Plex Watchlist automatically and downloads requested titles in top quality, or you can ask the MorpiceHub Assistant right here!",
  "whyItHappens": "Our automation stack syncs your Plex Watchlist every few minutes and starts the download automatically.",
  "platforms": [
    {
      "id": "tv",
      "steps": [
        {
          "stepNumber": 1,
          "scene": "watchlist-1",
          "action": "Search for Any Title in Plex (Discover)",
          "details": [
            "Tap the Search icon (magnifying glass) in Plex on your phone, TV, or computer.",
            "Type the title of the movie or TV series.",
            "Even if it isn't on the server yet, Plex Discover will show it in the results."
          ],
          "highlightLabel": "Plex Global Search"
        },
        {
          "stepNumber": 2,
          "scene": "watchlist-2",
          "action": "Tap 'Add to Watchlist' (Bookmark)",
          "details": [
            "On the title page, click the 'Add to Watchlist' bookmark button.",
            "That's it! Within a few minutes the server starts downloading it automatically and notifies you when ready."
          ],
          "highlightLabel": "Add to Watchlist"
        }
      ],
      "proTip": "Ask the Assistant anytime: 'What is the status of my request?' to see live download progress!"
    },
    {
      "id": "mobile",
      "steps": [
        {
          "stepNumber": 1,
          "scene": "assistant-request-1",
          "action": "Tell the Assistant What You Want",
          "details": [
            "On the Assistant tab, simply type e.g.: 'Can you add Dune Part Two?'",
            "The assistant finds the exact title and displays a confirmation card with the poster.",
            "Tap 'Add to Watchlist' and your request starts immediately!"
          ],
          "highlightLabel": "MorpiceHub Assistant"
        }
      ]
    }
  ]
};

export default guideContent;

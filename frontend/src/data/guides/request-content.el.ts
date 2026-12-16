import type { LocalizedGuideContent } from "../guidesTypes";

const guideContent: LocalizedGuideContent = {
  "id": "request-content",
  "lang": "el",
  "summary": "Δεν χρειάζεται να στέλνεις μηνύματα. Ο server ελέγχει αυτόματα το Plex Watchlist σου και κατεβάζει την ταινία ή τη σειρά σε κορυφαία ποιότητα, ή μπορείς να το ζητήσεις απευθείας από τον Βοηθό στο MorpiceHub!",
  "whyItHappens": "Το σύστημα αυτοματισμού (Pulsarr / Radarr / Sonarr) διαβάζει το Watchlist σου ανά λίγα λεπτά και ξεκινά αυτόματα τη λήψη.",
  "platforms": [
    {
      "id": "tv",
      "steps": [
        {
          "stepNumber": 1,
          "scene": "watchlist-1",
          "action": "Κάνε Search στο Plex (Discover)",
          "details": [
            "Πάτα το εικονίδιο αναζήτησης (μεγεθυντικός φακός) στην εφαρμογή Plex (κινητό, τηλεόραση ή web).",
            "Πληκτρολόγησε τον τίτλο της ταινίας ή της σειράς.",
            "Ακόμα κι αν δεν υπάρχει στον server, το Plex Discover θα την εμφανίσει κανονικά στα αποτελέσματα."
          ],
          "highlightLabel": "Plex Global Search"
        },
        {
          "stepNumber": 2,
          "scene": "watchlist-2",
          "action": "Πάτα «Add to Watchlist» (Σελιδοδείκτης)",
          "details": [
            "Στη σελίδα της ταινίας ή σειράς, πάτα το κουμπί «Add to Watchlist» (εικονίδιο σελιδοδείκτη).",
            "Αυτό ήταν! Μέσα σε λίγα λεπτά ο server ξεκινά αυτόματα τη λήψη και θα πάρεις ειδοποίηση μόλις είναι έτοιμο."
          ],
          "highlightLabel": "Add to Watchlist"
        }
      ],
      "proTip": "Μπορείς ανά πάσα στιγμή να ρωτήσεις τον Βοηθό: «Σε τι κατάσταση είναι το αίτημά μου;» για ζωντανή πρόοδο!"
    },
    {
      "id": "mobile",
      "steps": [
        {
          "stepNumber": 1,
          "scene": "assistant-request-1",
          "action": "Γράψε στον Βοηθό τι ψάχνεις",
          "details": [
            "Στην καρτέλα «Βοηθός», γράψε π.χ.: «Μπορείς να φέρεις το Dune 2;»",
            "Ο βοηθός θα σου δείξει κάρτα επιβεβαίωσης με την αφίσα της ταινίας ή σειράς.",
            "Πάτα «Προσθήκη στο Watchlist» και το αίτημα ξεκινάει αμέσως!"
          ],
          "highlightLabel": "MorpiceHub Assistant"
        }
      ]
    }
  ]
};

export default guideContent;

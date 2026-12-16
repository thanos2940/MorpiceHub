import type { LocalizedGuideContent } from "../guidesTypes";

const guideContent: LocalizedGuideContent = {
  "id": "pin-libraries",
  "lang": "el",
  "summary": "Το Plex δείχνει πρώτα τις δικές του δωρεάν ταινίες. Στο νέο Plex Mobile προσθέτεις τις βιβλιοθήκες του Morpice στα Αγαπημένα (καρδούλα ♥), ενώ σε TV & Desktop τις καρφιτσώνεις (Pin) στο πλαϊνό μενού!",
  "whyItHappens": "Το Plex προωθεί από προεπιλογή τις δικές του δωρεάν υπηρεσίες (Live TV & On Demand) στους νέους λογαριασμούς.",
  "platforms": [
    {
      "id": "mobile",
      "steps": [
        {
          "stepNumber": 1,
          "scene": "mobile-pin-1",
          "action": "Πάτα «Libraries» στην κάτω μπάρα",
          "details": [
            "Στη νέα εφαρμογή Plex (iOS & Android) δεν υπάρχει πια πλαϊνό μενού — η πλοήγηση είναι στην κάτω μπάρα.",
            "Πάτα την καρτέλα «Libraries» (δίπλα στο Home)."
          ],
          "highlightLabel": "Bottom Nav → Libraries"
        },
        {
          "stepNumber": 2,
          "scene": "mobile-pin-2",
          "action": "Πάτα την καρδούλα (♥) σε Ταινίες & Σειρές",
          "details": [
            "Πάτα τον επιλογέα βιβλιοθηκών πάνω αριστερά (ή «All Libraries») για να δεις τον MorpiceServer.",
            "Πάτα την καρδούλα (♥) δίπλα σε «Ταινίες» και «Σειρές» για να γίνουν Αγαπημένα.",
            "Τα αγαπημένα εμφανίζονται πλέον αυτόματα στην Αρχική (Home) και συγχρονίζονται με τον λογαριασμό σου!"
          ],
          "highlightLabel": "Αγαπημένα (♥)"
        }
      ],
      "proTip": "Κράτα πατημένη την καρτέλα «Libraries» στην κάτω μπάρα: ανοίγει αμέσως το γρήγορο μενού με τις αγαπημένες σου βιβλιοθήκες!"
    },
    {
      "id": "tv",
      "steps": [
        {
          "stepNumber": 1,
          "scene": "tv-pin-1",
          "action": "Αριστερό μενού → «More >»",
          "details": [
            "Στην αρχική της τηλεόρασης, πάτα το αριστερό βέλος για να ανοίξει η πλαϊνή μπάρα.",
            "Κατέβα μέχρι το «More >» (Περισσότερα) και πάτα OK."
          ],
          "highlightLabel": "More >"
        },
        {
          "stepNumber": 2,
          "scene": "tv-pin-2",
          "action": "Βρες τον MorpiceServer → ⋮ → «Pin to Sidebar»",
          "details": [
            "Κάτω από τον «MorpiceServer» θα δεις τις βιβλιοθήκες «Ταινίες» και «Σειρές».",
            "Πάτα το εικονίδιο με τις τρεις τελείες (⋮) δίπλα στην καθεμία και διάλεξε «Pin to Sidebar»."
          ],
          "highlightLabel": "⋮ → Pin to Sidebar"
        },
        {
          "stepNumber": 3,
          "scene": "tv-pin-3",
          "action": "Έτοιμο! Μόνιμα στην Αρχική σου",
          "details": [
            "Οι Ταινίες και οι Σειρές του Morpice εμφανίζονται πλέον μόνιμα πάνω πάνω στο αριστερό μενού και στην αρχική σου οθόνη."
          ],
          "highlightLabel": "Pinned!"
        }
      ],
      "proTip": "Μπορείς από τις τρεις τελείες (⋮) να κάνεις «Unpin» τα δωρεάν Plex Movies & TV / Live TV για απόλυτα καθαρή αρχική οθόνη."
    },
    {
      "id": "web",
      "steps": [
        {
          "stepNumber": 1,
          "scene": "web-pin-1",
          "action": "Αριστερή στήλη → More > → ⋮ → Pin",
          "details": [
            "Στο app.plex.tv ή στο Plex Desktop, πάτα «More >» κάτω στην αριστερή στήλη.",
            "Κάτω από τον MorpiceServer, πέρνα το ποντίκι πάνω από «Ταινίες» / «Σειρές», πάτα τις τρεις τελείες (⋮) και διάλεξε «Pin»."
          ],
          "highlightLabel": "More > → ⋮ → Pin"
        }
      ]
    }
  ]
};

export default guideContent;

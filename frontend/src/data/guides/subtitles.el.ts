import type { LocalizedGuideContent } from "../guidesTypes";

const guideContent: LocalizedGuideContent = {
  "id": "subtitles",
  "lang": "el",
  "summary": "Μάθε πώς να ανοίγεις ελληνικούς υπότιτλους SRT ενώ βλέπεις, πώς να αλλάζεις κανάλι ήχου, και τη βασική ρύθμιση «Burn Subtitles = Only Image Formats» που αποτρέπει το άσκοπο transcoding.",
  "whyItHappens": "Οι υπότιτλοι εικόνας (PGS/VOBSUB) ή λάθος ρύθμιση Burn Subtitles αναγκάζουν τον server να «κάψει» τους υπότιτλους πάνω στο βίντεο, κάνοντας βαρύ transcoding.",
  "platforms": [
    {
      "id": "tv",
      "steps": [
        {
          "stepNumber": 1,
          "scene": "tv-subtitles-1",
          "action": "Εμφάνισε τα χειριστήρια → εικονίδιο [CC]",
          "details": [
            "Όσο παίζει η ταινία ή το επεισόδιο, πάτα OK ή Κάτω Βέλος στο τηλεχειριστήριο.",
            "Πήγαινε στο εικονίδιο Υποτίτλων [CC] (δίπλα στον Ήχο / Audio) και πάτα OK."
          ],
          "highlightLabel": "Player Controls → [CC]"
        },
        {
          "stepNumber": 2,
          "scene": "tv-subtitles-2",
          "action": "Διάλεξε Ελληνικά (SRT) & έλεγξε τον Ήχο",
          "details": [
            "Διάλεξε τον ελληνικό υπότιτλο που γράφει «SRT» ή «External» — παίζει άμεσα Direct Play.",
            "Αν λείπει ελληνικός υπότιτλος, πάτα «Search for Subtitles…» κάτω κάτω ή ζήτα τον από την καρτέλα «Υπότιτλοι» του MorpiceHub.",
            "Από την καρτέλα «Audio» δίπλα, προτίμησε Dolby Digital (EAC3/AC3) ή AAC αν ο ήχος κολλάει σε DTS/TrueHD."
          ],
          "highlightLabel": "Ελληνικά (SRT)"
        },
        {
          "stepNumber": 3,
          "scene": "tv-subtitles-3",
          "action": "Settings → Subtitles → Burn Subtitles: Only Image Formats",
          "details": [
            "Από το κεντρικό μενού του Plex TV, πήγαινε Settings → Subtitles (ή Advanced).",
            "Βάλε το «Burn Subtitles» σε «Only Image Formats» — έτσι οι SRT υπότιτλοι δεν κάνουν ποτέ transcoding!"
          ],
          "highlightLabel": "Burn Subtitles: Only Image Formats"
        }
      ],
      "proTip": "Για να ανοίγουν πάντα αυτόματα ελληνικοί υπότιτλοι: Account Settings → Audio & Subtitle Settings → Subtitle Language: Greek & Subtitle Mode: Always Enabled.",
      "watchOut": "Απόφυγε υποτίτλους «PGS / VOBSUB» αν βλέπεις κολλήματα. Προτίμησε πάντα «SRT»."
    },
    {
      "id": "mobile",
      "steps": [
        {
          "stepNumber": 1,
          "scene": "mobile-subtitles-1",
          "action": "Πάτα την οθόνη → εικονίδιο [CC]",
          "details": [
            "Όσο παίζει το βίντεο, πάτα μία φορά στην οθόνη για να εμφανιστούν τα χειριστήρια.",
            "Πάτα το εικονίδιο Υποτίτλων [CC] (ή το γρανάζι ρυθμίσεων) κάτω δεξιά."
          ],
          "highlightLabel": "Subtitles [CC]"
        },
        {
          "stepNumber": 2,
          "scene": "mobile-subtitles-2",
          "action": "Διάλεξε Ελληνικά (SRT) ή Search",
          "details": [
            "Επίλεξε τον ελληνικό υπότιτλο «Ελληνικά (SRT)» από το κάτω φύλλο.",
            "Αν δεν υπάρχει ελληνικός, πάτα «Search OpenSubtitles…» ή ζήτησέ τον από τον Βοηθό του MorpiceHub."
          ],
          "highlightLabel": "Ελληνικά (SRT)"
        },
        {
          "stepNumber": 3,
          "scene": "mobile-subtitles-3",
          "action": "Settings → Subtitles → Burn: Only Image Formats",
          "details": [
            "Από το Προφίλ σου πάνω δεξιά → Settings → Subtitles.",
            "Βάλε το «Burn Subtitles» σε «Only Image Formats» για 100% Direct Play."
          ],
          "highlightLabel": "Burn Subtitles: Only Image Formats"
        }
      ],
      "proTip": "Αν οι υπότιτλοι τρέχουν λίγο μπροστά ή πίσω, ρύθμισε το «Subtitle Offset» μέσα από το μενού υποτίτλων."
    },
    {
      "id": "web",
      "steps": [
        {
          "stepNumber": 1,
          "scene": "web-subtitles-1",
          "action": "Πάτα [CC] στη μπάρα του player → Ελληνικά (SRT)",
          "details": [
            "Κούνα το ποντίκι όσο παίζει το βίντεο και πάτα το εικονίδιο [CC] κάτω δεξιά.",
            "Επίλεξε «Ελληνικά (SRT)» (ή «More…» για αναζήτηση)."
          ],
          "highlightLabel": "[CC] → Ελληνικά (SRT)"
        },
        {
          "stepNumber": 2,
          "scene": "web-subtitles-2",
          "action": "Settings → Player → Burn Subtitles: Only Image Formats",
          "details": [
            "Πάτα το εικονίδιο Settings (κλειδί) πάνω δεξιά → στην αριστερή στήλη διάλεξε «Player».",
            "Άλλαξε το «Burn Subtitles» σε «Only Image Formats» και πάτα «Save Changes»."
          ],
          "highlightLabel": "Burn Subtitles: Only Image Formats"
        }
      ]
    }
  ]
};

export default guideContent;

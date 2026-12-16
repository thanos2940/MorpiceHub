import type { LocalizedGuideContent } from "../guidesTypes";

const guideContent: LocalizedGuideContent = {
  "id": "getting-started",
  "lang": "el",
  "summary": "Έλαβες πρόσκληση για τον server Morpice; Ακολούθησε αυτά τα 3 απλά βήματα για να φτιάξεις τον δωρεάν λογαριασμό σου, να βάλεις το Plex σε κάθε συσκευή και να δεις όλη τη συλλογή.",
  "whyItHappens": "Δεν χρειάζεται ποτέ να πληρώσεις συνδρομή Plex Pass. Η πρόσβαση στον server είναι εντελώς δωρεάν για τους προσκεκλημένους.",
  "platforms": [
    {
      "id": "tv",
      "steps": [
        {
          "stepNumber": 1,
          "scene": "invite-1",
          "action": "Αποδοχή της Πρόσκλησης (Invite Email)",
          "details": [
            "Άνοιξε το email σου και βρες το μήνυμα από το Plex («Morpice shared libraries with you»).",
            "Πάτα το χρυσό κουμπί «Accept Invitation».",
            "Αν δεν έχεις λογαριασμό, κάνε δωρεάν εγγραφή με το email σου (χωρίς Plex Pass)."
          ],
          "highlightLabel": "Accept Invitation"
        },
        {
          "stepNumber": 2,
          "scene": "invite-2",
          "action": "Κατέβασε τη δωρεάν Εφαρμογή Plex",
          "details": [
            "Στην τηλεόραση (Samsung, LG, Android TV, Apple TV, PS5): ψάξε «Plex» στο store και κάνε εγκατάσταση.",
            "Στο κινητό (App Store / Google Play) ή στον υπολογιστή (Windows / Mac): κατέβασε το «Plex»."
          ],
          "highlightLabel": "Plex App (Free)"
        },
        {
          "stepNumber": 3,
          "scene": "invite-3",
          "action": "Συνδέσου μέσω plex.tv/link",
          "details": [
            "Άνοιξε την εφαρμογή στην τηλεόραση και πάτα «Sign In».",
            "Θα εμφανιστεί ένας 4ψήφιος κωδικός. Άνοιξε στο κινητό το plex.tv/link και πληκτρολόγησέ τον.",
            "Σε λίγα δευτερόλεπτα η τηλεόρασή σου συνδέεται αυτόματα!"
          ],
          "highlightLabel": "plex.tv/link"
        }
      ],
      "proTip": "Αμέσως μετά τη σύνδεση, δες τους οδηγούς «Αγαπημένες Βιβλιοθήκες» και «Ποιότητα Εικόνας (Maximum)» — παίρνει 1 λεπτό!"
    }
  ]
};

export default guideContent;

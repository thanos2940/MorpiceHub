import type { LocalizedGuideContent } from "../guidesTypes";

const guideContent: LocalizedGuideContent = {
  "id": "playback-quality",
  "lang": "el",
  "summary": "Το Plex από προεπιλογή περιορίζει την ποιότητα σε χαμηλή ανάλυση (720p / 2 Mbps) εκτός σπιτιού. Αλλάζοντάς το σε «Maximum / Original» και κλείνοντας το Auto Adjust Quality, το βίντεο παίζει απευθείας (Direct Play) χωρίς καθυστερήσεις.",
  "whyItHappens": "Όταν η ποιότητα είναι περιορισμένη, ο server αναγκάζεται να μετατρέψει (transcode) το βίντεο live. Αν η επεξεργασία δεν προλαβαίνει, η εικόνα θολώνει ή κάνει buffering.",
  "platforms": [
    {
      "id": "tv",
      "steps": [
        {
          "stepNumber": 1,
          "scene": "tv-quality-1",
          "action": "Άνοιξε τις Ρυθμίσεις (Settings)",
          "details": [
            "Στην αρχική οθόνη του Plex, πάτα αριστερά για να ανοίξει το πλαϊνό μενού.",
            "Κατέβα κάτω κάτω και διάλεξε το γρανάζι «Settings» (σε κάποιες TV είναι πάνω δεξιά στο όνομά σου → Settings)."
          ],
          "highlightLabel": "Settings (Γρανάζι)"
        },
        {
          "stepNumber": 2,
          "scene": "tv-quality-2",
          "action": "Μπες στο «Video Quality» → «Remote Streaming»",
          "details": [
            "Στην αριστερή λίστα των ρυθμίσεων διάλεξε «Video Quality» (σε παλιότερες εκδόσεις: «Video»).",
            "Κλείσε το «Auto Adjust Quality» (Off) και άνοιξε το «Play smaller videos at original quality» (On).",
            "Μετά πάτα «Remote Streaming»."
          ],
          "highlightLabel": "Video Quality → Remote Streaming"
        },
        {
          "stepNumber": 3,
          "scene": "tv-quality-3",
          "action": "Διάλεξε «Maximum» (ή «Original»)",
          "details": [
            "Πάτα OK στο τηλεχειριστήριο και διάλεξε «Maximum» (Μέγιστη) ή «Original» (Αρχική).",
            "Αν υπάρχει ξεχωριστή ρύθμιση «Home Streaming», βάλε κι αυτή σε «Maximum»."
          ],
          "highlightLabel": "Remote Streaming: Maximum"
        }
      ],
      "proTip": "Κάν' το μία φορά σε κάθε τηλεόραση του σπιτιού — η ρύθμιση αποθηκεύεται τοπικά στη συσκευή.",
      "watchOut": "Σε νεότερες εκδόσεις μπορεί να δεις «Quality Suggestions». Αν είναι ενεργό, το Plex προτείνει μόνο του πτώση ποιότητας αν κολλήσει — και εμφανίζεται όριο «Maximum Remote Quality». Άφησέ το στο Unlimited / Maximum."
    },
    {
      "id": "apple-tv",
      "steps": [
        {
          "stepNumber": 1,
          "scene": "appletv-quality-1",
          "action": "Πάνω μπάρα → Προφίλ → Settings",
          "details": [
            "Στην αρχική οθόνη του Plex στο Apple TV, πάτα προς τα πάνω για να φτάσεις στην πάνω μπάρα.",
            "Διάλεξε το κυκλικό εικονίδιο του προφίλ σου δεξιά και μετά «Settings»."
          ],
          "highlightLabel": "Profile → Settings"
        },
        {
          "stepNumber": 2,
          "scene": "appletv-quality-2",
          "action": "Βάλε «Remote Streaming Quality» σε Maximum",
          "details": [
            "Στις ρυθμίσεις «Video Quality», βάλε το «Remote Streaming Quality» σε «Maximum».",
            "Βάλε και το «Local Network Streaming» σε «Maximum», κλείσε το «Auto Adjust Quality» (Off) και ενεργοποίησε το «Play Smaller Videos at Original Quality»."
          ],
          "highlightLabel": "Remote Streaming: Maximum"
        }
      ],
      "proTip": "Το Apple TV 4K παίζει σχεδόν όλα τα formats Direct Play χωρίς κανένα transcoding."
    },
    {
      "id": "mobile",
      "steps": [
        {
          "stepNumber": 1,
          "scene": "mobile-quality-1",
          "action": "Προφίλ (πάνω δεξιά) → Settings",
          "details": [
            "Άνοιξε την εφαρμογή Plex στο κινητό ή στο tablet.",
            "Πάνω δεξιά στην μπάρα (δίπλα σε Search & Cast), πάτα τη φωτογραφία προφίλ σου.",
            "Στο μενού που ανοίγει, πάτα «Settings» (το γρανάζι)."
          ],
          "highlightLabel": "Profile → Settings"
        },
        {
          "stepNumber": 2,
          "scene": "mobile-quality-2",
          "action": "Video & Audio → Remote Streaming: Maximum",
          "details": [
            "Πάτα «Video & Audio» (ή «Quality»).",
            "Βάλε το «Remote Streaming Quality» σε «Maximum» (ή «Original»).",
            "Κλείσε το «Auto Adjust Quality» (Off) και άσε ανοιχτό το «Play Smaller Videos at Original Quality»."
          ],
          "highlightLabel": "Remote Streaming: Maximum"
        }
      ],
      "proTip": "Αν βλέπεις με δεδομένα κινητής (4G/5G) και θες οικονομία MB, μπορείς να το ρυθμίσεις προσωρινά σε 4–8 Mbps από τις ρυθμίσεις αναπαραγωγής."
    },
    {
      "id": "web",
      "steps": [
        {
          "stepNumber": 1,
          "scene": "web-quality-1",
          "action": "Πάτα το εικονίδιο Settings (κλειδί) πάνω δεξιά",
          "details": [
            "Άνοιξε το app.plex.tv ή την εφαρμογή Plex for Windows / Mac.",
            "Πάνω δεξιά στην μπάρα, πάτα το εικονίδιο ρυθμίσεων (γαλλικό κλειδί 🔧)."
          ],
          "highlightLabel": "Settings (Wrench)"
        },
        {
          "stepNumber": 2,
          "scene": "web-quality-2",
          "action": "Plex Web → Quality → Video Quality: Maximum",
          "details": [
            "Στην αριστερή στήλη, κάτω από το «Plex Web» (ή «Plex Desktop»), πάτα «Quality».",
            "Στο «Internet Streaming», άλλαξε το «Video Quality» σε «Maximum».",
            "Ξετσέκαρε το «Automatically adjust quality», τσέκαρε το «Play smaller videos at original quality» και πάτα «Save Changes»."
          ],
          "highlightLabel": "Internet Streaming: Maximum"
        }
      ],
      "proTip": "Στον υπολογιστή, η δωρεάν εφαρμογή «Plex for Windows / Mac» παίζει Direct Play ασύγκριτα καλύτερα από Chrome / Edge / Safari."
    }
  ]
};

export default guideContent;

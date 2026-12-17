/** @type {import('tailwindcss').Config} */
export default {
  content: ["./index.html", "./src/**/*.{ts,tsx}"],
  // A tap on iOS fires :hover and leaves it stuck until the next tap
  // elsewhere, so every hover style became a second "pressed" look that
  // never went away. Hover now only exists where there is a real pointer.
  future: {
    hoverOnlyWhenSupported: true,
  },
  theme: {
    extend: {
      colors: {
        // --- Semantic layer ---------------------------------------------
        // Modelled on iOS's dark-mode system colours, warmed to the brand.
        // New UI should reach for these rather than the raw scales below:
        // they encode *role* (background, grouped cell, secondary text), so
        // contrast stays consistent screen to screen.
        //
        // Deliberately soft. Text is off-white rather than pure white and the
        // background is lifted off black, which lowers glare on OLED phones
        // without costing legibility (label on canvas is still ~14:1). Colour
        // is kept for meaning — the one primary action on a screen, and real
        // warnings — so it still stands out when it appears.
        canvas: "#141211", // systemBackground
        // Surfaces are glass: translucent over the ambient background, so
        // the warm light behind the app shows through every card. The
        // `solid` pair is for things that must hide what is under them
        // (sheets, a row sliding over its delete button).
        surface: {
          DEFAULT: "rgb(255 246 236 / 0.055)",
          2: "rgb(255 246 236 / 0.085)",
          3: "rgb(255 246 236 / 0.13)",
          solid: "#1d1a18",
          "solid-2": "#2a2623",
          bubble: "#443026", // user chat message bubble fill
          composer: "#1b1816", // active chat composer shell fill
        },
        label: {
          DEFAULT: "#ebe5de", // label
          2: "rgb(235 229 222 / 0.70)", // secondaryLabel (>= 7:1 on canvas/surface)
          3: "rgb(235 229 222 / 0.60)", // tertiaryLabel, placeholders (>= 4.5:1 AA across nested dark surfaces)
        },
        sep: "rgb(255 248 240 / 0.08)", // separator (hairlines)
        fill: {
          DEFAULT: "rgb(255 246 236 / 0.06)", // quaternarySystemFill
          2: "rgb(255 246 236 / 0.10)", // tertiarySystemFill
          3: "rgb(255 246 236 / 0.15)", // secondarySystemFill
        },
        accent: {
          DEFAULT: "#d88c5a", // a softened brand orange, for primary actions
          hover: "#e39a69", // pointer hover state for filled accent controls
          active: "#c97f50", // active press state for filled accent controls
          text: "#eba676", // tinted text and glyphs on dark
          on: "#24170f", // text sitting on an accent fill (6.8:1)
          "grad-from": "#f0b58a", // warm amber gradient highlight stop (send buttons)
          "grad-to": "#c9763f", // deep amber gradient shadow stop (send buttons)
          glow: "#f0c090", // luminous progress bar tail stop
        },
        headline: {
          from: "#fff5ec", // warm cream headline gradient start
          via: "#f3c39c", // warm peach headline gradient midpoint
          to: "#d9a6c4", // muted rose headline gradient end
        },
        // Status hues, desaturated so a screen full of them still rests the eye.
        positive: "#92c7a4",
        warning: "#dfbb77",
        danger: {
          DEFAULT: "#e3958f",
          on: "#2a1614", // text sitting on a danger fill
        },
        info: "#96b6dd",
        violet: "#b1a7e3",
        teal: "#86c5bf",
        // Control surfaces for segmented thumbs, toggle switch knobs, borders, and focus rings.
        control: {
          thumb: "#5a4c41",
          knob: "#f4efe9",
          border: "rgb(235 229 222 / 0.45)", // resting control boundaries (>= 3:1 WCAG AA non-text)
        },
        "focus-ring": "#eba676", // keyboard & pointer focus ring (>= 5:1 on dark controls)

        // Warm Roasted Espresso Palette
        cocoa: {
          950: "#120e0b",
          900: "#17120e",
          850: "#1e1712",
          800: "#261e17",
          750: "#2d231b",
          700: "#372b21",
          650: "#44352a",
          600: "#544234",
          500: "#705947",
          400: "#917761",
        },
        tangerine: {
          DEFAULT: "#f27212", // Plex Radiant Tangerine
          950: "#431407",
          900: "#7c2d12",
          800: "#9a3412",
          700: "#c2410c",
          600: "#ea580c",
          500: "#f27212", // Plex Radiant Tangerine
          450: "#ff781f",
          400: "#fb923c",
          300: "#fdba74",
          200: "#fed7aa",
          100: "#ffedd5",
          50: "#fff7ed",
          soft: "rgba(242, 114, 18, 0.15)",
        },
        sand: {
          950: "#1a1614",
          900: "#2c2622",
          800: "#453d36",
          700: "#5e544c",
          600: "#7d7166",
          500: "#9e9184",
          400: "#b8ada2",
          300: "#d3cbc2",
          200: "#e8e3dc",
          100: "#f4f1ec",
          50: "#fdfbf7",
        },
        sage: {
          950: "#022c22",
          900: "#064e3b",
          800: "#065f46",
          600: "#059669",
          500: "#10b981",
          400: "#34d399",
          300: "#6ee7b7",
          soft: "rgba(16, 185, 129, 0.15)",
        },

        // Legacy compatibility mappings to seamlessly shift existing views to the warm espresso palette
        ink: {
          950: "#120e0b",
          900: "#17120e",
          850: "#1e1712",
          800: "#261e17",
          700: "#332820",
          600: "#44362b",
          500: "#5c493b",
          400: "#7a6351",
        },
        haze: {
          400: "#9e9184",
          300: "#c2b6a9",
          200: "#e4ded6",
          100: "#fdfbf7",
        },
        iris: {
          600: "#c2410c",
          500: "#f27212",
          400: "#fb923c",
          soft: "rgba(242, 114, 18, 0.15)",
        },
        // These were single hex strings, which REPLACED Tailwind's built-in
        // amber/rose scales — so every `bg-amber-500/15`, `text-amber-400`,
        // `border-rose-500/30` in the app silently compiled to nothing and the
        // whole warning/error colour language rendered unstyled. Defined as
        // full scales here; `DEFAULT` keeps the bare `bg-rose` / `text-rose`
        // usages working.
        mint: "#10b981",
        amber: {
          DEFAULT: "#f59e0b",
          950: "#451a03",
          900: "#78350f",
          800: "#92400e",
          700: "#b45309",
          600: "#d97706",
          500: "#f59e0b",
          400: "#fbbf24",
          300: "#fcd34d",
          200: "#fde68a",
          100: "#fef3c7",
          50: "#fffbeb",
        },
        rose: {
          DEFAULT: "#f43f5e",
          950: "#4c0519",
          900: "#881337",
          800: "#9f1239",
          700: "#be123c",
          600: "#e11d48",
          500: "#f43f5e",
          400: "#fb7185",
          300: "#fda4af",
          200: "#fecdd3",
          100: "#ffe4e6",
          50: "#fff1f2",
        },
      },
      fontFamily: {
        // San Francisco first: on iPhone and iPad the app should read in the
        // system face, which is what makes it feel native rather than like a
        // web page. Everywhere else (Android, Windows) Inter carries the same
        // proportions, with the platform font as the offline fallback.
        sans: [
          "-apple-system",
          "BlinkMacSystemFont",
          "Inter",
          "Segoe UI Variable Text",
          "Segoe UI",
          "Roboto",
          "Helvetica Neue",
          "Arial",
          "sans-serif",
        ],
        mono: ["ui-monospace", "SFMono-Regular", "Menlo", "monospace"],
      },
      // Apple's Dynamic Type ramp at the default ("Large") setting. Body text
      // is 17px, not the web's 14px: this app is read on phones, often by
      // people who are not technical. Use these names for all new text.
      //
      // Every size is multiplied by --dt, which main.tsx sets from the
      // reader's own text-size preference (iOS Settings → Display → Text Size,
      // or the browser's font size elsewhere). Only text scales: spacing and
      // icons keep their size, as they do in native apps.
      fontSize: {
        caption2: ["calc(11px * var(--dt, 1))", { lineHeight: "1.18", letterSpacing: "0.01em" }],
        caption: ["calc(12px * var(--dt, 1))", { lineHeight: "1.333" }],
        footnote: ["calc(13px * var(--dt, 1))", { lineHeight: "1.385", letterSpacing: "-0.004em" }],
        subhead: ["calc(15px * var(--dt, 1))", { lineHeight: "1.333", letterSpacing: "-0.012em" }],
        callout: ["calc(16px * var(--dt, 1))", { lineHeight: "1.3125", letterSpacing: "-0.014em" }],
        body: ["calc(17px * var(--dt, 1))", { lineHeight: "1.41", letterSpacing: "-0.018em" }],
        title3: ["calc(20px * var(--dt, 1))", { lineHeight: "1.25", letterSpacing: "-0.02em" }],
        title2: ["calc(22px * var(--dt, 1))", { lineHeight: "1.27", letterSpacing: "-0.022em" }],
        title1: ["calc(28px * var(--dt, 1))", { lineHeight: "1.21", letterSpacing: "-0.024em" }],
        large: ["calc(34px * var(--dt, 1))", { lineHeight: "1.2", letterSpacing: "-0.028em" }],
      },
      borderRadius: {
        // Grouped lists and cards. One radius everywhere is most of what
        // makes a set of screens look like one app.
        card: "20px",
        sheet: "28px",
      },
      boxShadow: {
        // Floating glass: a lit top edge, a faint rim, and a soft drop.
        glass:
          "inset 0 0.5px 0 rgb(255 255 255 / 0.14), inset 0 0 0 0.5px rgb(255 255 255 / 0.06), 0 12px 32px -8px rgb(0 0 0 / 0.65)",
        thumb: "0 3px 8px rgb(0 0 0 / 0.28), 0 0.5px 0 rgb(255 255 255 / 0.08) inset",
      },
      // Apple's motion is asymmetric: it leaves quickly and settles slowly,
      // so nothing ever appears to stop abruptly. These are all
      // "ease-out"-shaped for that reason — never ease-in-out.
      transitionTimingFunction: {
        // DEFAULT drives every `transition-*` utility that doesn't name a
        // curve, so the whole app inherits the slow settle rather than
        // Tailwind's brisk ease-in-out.
        DEFAULT: "cubic-bezier(0.16, 1, 0.3, 1)",
        spring: "cubic-bezier(0.16, 1, 0.3, 1)", // easeOutExpo
        smooth: "cubic-bezier(0.22, 1, 0.36, 1)", // easeOutQuint
        ios: "cubic-bezier(0.32, 0.72, 0, 1)", // iOS sheet presentation
        "bounce-soft": "cubic-bezier(0.34, 1.56, 0.64, 1)",
      },
      transitionDuration: {
        // Likewise: `transition-all` alone bakes in a duration, and 150ms felt
        // twitchy. Explicit `duration-*` classes still win over this.
        DEFAULT: "350ms",
        250: "250ms",
        350: "350ms",
        400: "400ms",
        450: "450ms",
        600: "600ms",
      },
      keyframes: {
        "fade-up": {
          from: { opacity: "0", transform: "translateY(12px)" },
          to: { opacity: "1", transform: "translateY(0)" },
        },
        "fade-down": {
          from: { opacity: "0", transform: "translateY(-10px)" },
          to: { opacity: "1", transform: "translateY(0)" },
        },
        "slide-up-sheet": {
          from: { transform: "translateY(100%)" },
          to: { transform: "translateY(0)" },
        },
        "fade-in": {
          from: { opacity: "0" },
          to: { opacity: "1" },
        },
        "scale-in": {
          from: { opacity: "0", transform: "scale(0.94)" },
          to: { opacity: "1", transform: "scale(1)" },
        },
        "bubble-in": {
          "0%": { opacity: "0", transform: "scale(0.97) translateY(6px)" },
          "100%": { opacity: "1", transform: "scale(1) translateY(0)" },
        },
        "pulse-soft": {
          "0%, 100%": { opacity: "0.35" },
          "50%": { opacity: "1" },
        },
        shimmer: {
          "0%": { transform: "translateX(-100%)" },
          "100%": { transform: "translateX(100%)" },
        },
        // Ends on `transform: none`, not translateY(0): a retained transform
        // makes the page a containing block, which silently re-anchors any
        // `position: fixed` descendant to the page instead of the screen.
        "page-in": {
          from: { opacity: "0", transform: "translateY(10px) scale(0.985)" },
          to: { opacity: "1", transform: "none" },
        },
        rise: {
          from: { opacity: "0", transform: "translateY(14px)" },
          to: { opacity: "1", transform: "none" },
        },
        "bubble-user": {
          from: { opacity: "0", transform: "translateY(12px) scale(0.92)" },
          to: { opacity: "1", transform: "none" },
        },
        "bubble-assistant": {
          from: { opacity: "0", transform: "translateY(8px)" },
          to: { opacity: "1", transform: "none" },
        },
        "dot-pulse": {
          "0%": { transform: "scale(1)", opacity: "0.75" },
          "70%, 100%": { transform: "scale(2.8)", opacity: "0" },
        },
        sheen: {
          "0%, 55%": { transform: "translateX(-120%)", opacity: "0" },
          "60%": { opacity: "1" },
          "95%": { opacity: "1" },
          "100%": { transform: "translateX(120%)", opacity: "0" },
        },
        "push-in": {
          from: { opacity: "0", transform: "translateX(28px)" },
          to: { opacity: "1", transform: "none" },
        },
        "sheet-in": {
          from: { transform: "translateY(100%)" },
          to: { transform: "none" },
        },
        "sheet-out": {
          from: { transform: "translateY(var(--sheet-drag, 0px))" },
          to: { transform: "translateY(100%)" },
        },
        "dialog-in": {
          from: { opacity: "0", transform: "scale(1.06)" },
          to: { opacity: "1", transform: "none" },
        },
        "dialog-out": {
          from: { opacity: "1", transform: "none" },
          to: { opacity: "0", transform: "scale(0.96)" },
        },
        "fade-out": {
          from: { opacity: "1" },
          to: { opacity: "0" },
        },
        "banner-in": {
          from: { opacity: "0", transform: "translateY(-120%) scale(0.96)" },
          to: { opacity: "1", transform: "none" },
        },
        "stagger-in": {
          from: { opacity: "0", transform: "translateY(10px)" },
          to: { opacity: "1", transform: "none" },
        },
        "toast-in": {
          from: { opacity: "0", transform: "translateY(-48px) scale(0.95)" },
          to: { opacity: "1", transform: "none" },
        },
        "toast-out": {
          from: { opacity: "1", transform: "translateY(var(--toast-drag, 0px)) scale(1)" },
          to: { opacity: "0", transform: "translateY(-48px) scale(0.95)" },
        },
        "toast-progress": {
          from: { transform: "scaleX(1)" },
          to: { transform: "scaleX(0)" },
        },
      },
      animation: {
        "fade-up": "fade-up 0.45s cubic-bezier(0.16, 1, 0.3, 1) both",
        "fade-down": "fade-down 0.4s cubic-bezier(0.16, 1, 0.3, 1) both",
        "slide-up-sheet": "slide-up-sheet 0.5s cubic-bezier(0.32, 0.72, 0, 1) both",
        "fade-in": "fade-in 0.35s cubic-bezier(0.32, 0.72, 0, 1) both",
        "scale-in": "scale-in 0.4s cubic-bezier(0.16, 1, 0.3, 1) both",
        "bubble-in": "bubble-in 0.42s cubic-bezier(0.16, 1, 0.3, 1) both",
        "pulse-soft": "pulse-soft 2.2s cubic-bezier(0.4, 0, 0.6, 1) infinite",
        shimmer: "shimmer 2.5s ease-in-out infinite",
        // Entrances fill `backwards` only: once finished they leave no
        // transform behind, so gestures (swipe back) can move the page freely.
        "page-in": "page-in 0.6s cubic-bezier(0.22, 1, 0.36, 1) backwards",
        rise: "rise 0.8s cubic-bezier(0.22, 1, 0.36, 1) backwards",
        "bubble-user": "bubble-user 0.55s cubic-bezier(0.34, 1.3, 0.64, 1) backwards",
        "bubble-assistant": "bubble-assistant 0.7s cubic-bezier(0.22, 1, 0.36, 1) backwards",
        "dot-pulse": "dot-pulse 2.4s cubic-bezier(0.22, 1, 0.36, 1) infinite",
        sheen: "sheen 6s ease-in-out infinite",
        "push-in": "push-in 0.42s cubic-bezier(0.32, 0.72, 0, 1) backwards",
        // `backwards`, not `both`: a fill that outlives the entrance would pin
        // the transform and freeze drag-to-dismiss.
        "sheet-in": "sheet-in 0.5s cubic-bezier(0.32, 0.72, 0, 1) backwards",
        "sheet-out": "sheet-out 0.3s cubic-bezier(0.32, 0.72, 0, 1) both",
        "dialog-in": "dialog-in 0.3s cubic-bezier(0.22, 1, 0.36, 1) backwards",
        "dialog-out": "dialog-out 0.2s cubic-bezier(0.32, 0.72, 0, 1) both",
        "fade-out": "fade-out 0.25s cubic-bezier(0.32, 0.72, 0, 1) both",
        "banner-in": "banner-in 0.5s cubic-bezier(0.32, 0.72, 0, 1) both",
        "stagger-in": "stagger-in 0.32s cubic-bezier(0.22, 1, 0.36, 1) backwards",
        "toast-in": "toast-in 0.32s cubic-bezier(0.16, 1, 0.3, 1) backwards",
        "toast-out": "toast-out 0.24s cubic-bezier(0.32, 0.72, 0, 1) both",
        "toast-progress": "toast-progress 5s linear forwards",
      },
    },
  },
  plugins: [],
};

---
title: Subtitles — finding and turning them on
summary: Enable Greek subtitles, get them made when none are there, fix subtitles that are out of sync, and avoid the setting that ruins quality.
tags: [subtitles, greek, opensubtitles, subs, captions, language, burn, sync, offset, delay, early, late]
icon: captions
order: 30
---

# Subtitles

## Turning on subtitles while watching

1. Start playing something.
2. Bring up the player controls (tap the screen, or move the mouse).
3. Select the **speech bubble** icon — on some apps it looks like a small
   rectangle with lines in it.
4. Pick the subtitle track you want from the list.

If a Greek track is already in the file, it appears here straight away.

## Making Greek the default

So you do not have to do this every single time:

1. **Profile picture → Settings → Player** (on mobile) or
   **Settings → Player** (on web/desktop).
2. Set **Subtitle language** to **Greek**.
3. Set **Subtitle mode** to **Always enabled** if you want subtitles on by
   default, or **Manually selected** if you only want them sometimes.

Plex will now pick a Greek track automatically whenever one exists.

## When there is no Greek track

**The easiest way:** ask the assistant, or open the **Subtitles** tab, and ask
for Greek subtitles — for an episode, a season or the whole series. The server
makes them from the English ones and they appear in Plex by themselves. You get
a notification when they are ready.

If the Greek subtitles that are there are bad (wrong names, mistakes), you can
ask for a **new translation** the same way; it replaces the current ones.

You can also search OpenSubtitles from the player.

1. Open the subtitle menu in the player as above.
2. Choose **Search for subtitles** at the bottom of the list.
3. Set the language to **Greek** and search.
4. Pick a result — ones with more downloads are usually better synced.

The subtitle is downloaded and applied immediately, and it stays attached for
next time.

If the search returns nothing at all, ask here. Some titles genuinely have no
Greek subtitles available yet, and the assistant can pass the request on.

## When subtitles are out of sync

If the subtitles appear **before** or **after** people speak, by the same amount
the whole time, the player can move them:

1. While it plays, open the subtitle menu (or the playback settings) and find
   **Subtitle offset**.
2. Each press moves them only 0.05 seconds, so jump in steps of about **half a
   second** (10 presses):
   - subtitles come **too early** → move **towards +** (shows them later),
   - subtitles come **too late** → move **towards −** (shows them earlier).
3. When they are close, single presses to fine-tune.

When it lines up, tell the assistant how much it took (for example "1.5 seconds
early"). It can **fix the file for everyone**, so nobody has to adjust it again —
then set the offset back to 0.

Two exceptions:

- **Only on one device** (a TV with a soundbar, Bluetooth headphones): that
  device adds a delay. Keep the offset on that device; the file is fine.
- **Fine at the start, worse and worse later**: the subtitle was made for a
  different version of the video, and an offset cannot fix it. Tell the
  assistant, so it can let the owner know.

## Important: subtitles and playback quality

There are two kinds of subtitle:

- **Text subtitles** (SRT, ASS) — sent to your device and drawn there. Cheap,
  no effect on quality.
- **Image subtitles** (PGS, VOBSUB) — actual pictures, common in Blu-ray rips.
  These cannot be sent as text, so the server has to **burn** them into the
  video, which means re-encoding the whole stream.

Burned-in subtitles are one of the most common causes of buffering and a softer
picture on this server. If playback gets worse the moment you turn subtitles
on, that is almost certainly why.

**The fix:**
1. In Plex app settings (**Settings → Subtitles** on TV/Mobile or **Settings → Player** on Web/Desktop), set **Burn Subtitles** to **Only Image Formats** so SRT text tracks always Direct Play.
2. Open the playback subtitle menu and pick a Greek track marked **SRT**. If only an image track (PGS/VOBSUB) exists, use **Search for subtitles** or request Greek SRT subtitles from MorpiceHub.

If you are unsure, just ask here — the assistant can look at your stream and
tell you whether subtitles are what is slowing it down.

---
title: Buffering and picture quality
summary: Why streams stutter or look soft, and the one setting that fixes most of it.
tags: [buffering, quality, lag, stutter, transcode, direct play, slow, bitrate, resolution]
icon: gauge
order: 50
---

# Buffering and picture quality

## The one setting worth changing

Plex caps quality by default when you watch away from home, and most people
never change it. This is the most common reason a stream looks soft or keeps
dropping resolution.

1. **Mobile:** Profile avatar (top right) → **Settings** (gear) → **Video & Audio / Quality**.
   **Smart TV:** Left rail → **Settings** → **Video Quality**.
   **Web / Desktop:** Top-right **Settings** (wrench icon) → **Plex Web / Desktop** → **Quality**.
2. Set **Remote Streaming Quality** (or **Internet Streaming → Video Quality** on Web) to **Maximum** (or **Original**).
3. Turn **Auto Adjust Quality / Automatically adjust quality** **Off** (unchecked) and turn **Play smaller videos at original quality** **On**.
4. If there is a separate **Home Streaming Quality**, set that to **Maximum** too (and click **Save Changes** on Web).

Do this on every device you watch on — the setting does not follow you between
them.

## Direct play vs transcoding

**Direct play** means the server sends the file untouched. Nothing is converted,
quality is perfect, and the server barely works. This is what you want.

**Transcoding** means the server has to convert the video on the fly, because
something about the file does not suit your device or your quality setting. It
works, but it uses a lot of the server's power, and if it cannot convert fast
enough you get buffering.

Common reasons a stream transcodes:

- **Your quality setting is capped** — fix it with the steps above. This is the
  easiest and most common one.
- **Image-based subtitles are on** — the whole picture must be re-encoded to
  paint them in. See the subtitles guide for how to switch to a text track.
- **Your device cannot play the video format** — some TVs and browsers cannot
  handle certain codecs. Not much you can do about this one.
- **Your connection is genuinely too slow** for the original file.

## If it still buffers

1. Check whether it is only one title or everything. If it is one, that file
   may be a problem.
2. Try a different app — Chrome in particular transcodes far more than the
   phone or TV apps.
3. On Wi-Fi, try moving closer to the router, or test on mobile data.
4. Pause for thirty seconds and let it build a buffer, then resume.

## Just ask

The assistant on this page can look at your actual stream while it is playing
and tell you exactly what is happening — whether you are transcoding, why, how
busy the server is, and whether it is your end or the server's.

Start playing the thing that is giving you trouble, then ask. It cannot see
anything useful if nothing is playing.

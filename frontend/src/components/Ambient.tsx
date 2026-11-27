/**
 * The warm light behind the whole app: three large soft glows drifting very
 * slowly, fading into the background towards the bottom so lists and the tab
 * bar stay on a calm ground. Purely decorative; the parent must be
 * `position: relative` and paint its content above it.
 */
export function Ambient() {
  return (
    <div className="ambient" aria-hidden="true">
      <span
        className="animate-orb-a"
        style={{
          left: -140,
          top: -160,
          width: 460,
          height: 460,
          background: "radial-gradient(circle, rgb(216 140 90 / 0.42), rgb(216 140 90 / 0) 68%)",
        }}
      />
      <span
        className="animate-orb-b"
        style={{
          right: -180,
          top: 160,
          width: 420,
          height: 420,
          background: "radial-gradient(circle, rgb(150 110 170 / 0.3), rgb(150 110 170 / 0) 68%)",
        }}
      />
      <span
        className="animate-orb-a"
        style={{
          left: -80,
          bottom: 40,
          width: 360,
          height: 360,
          animationDelay: "-11s",
          background: "radial-gradient(circle, rgb(110 150 150 / 0.2), rgb(110 150 150 / 0) 68%)",
        }}
      />
    </div>
  );
}

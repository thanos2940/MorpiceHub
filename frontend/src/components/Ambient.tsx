/**
 * The warm light behind the whole app: a static multi-stop radial gradient
 * layer fading into the background towards the bottom so lists and the tab
 * bar stay on a calm ground without invalidating `backdrop-filter` glass
 * regions on idle frames. Purely decorative; the parent must be
 * `position: relative` and paint its content above it.
 */
export function Ambient() {
  return (
    <div className="ambient" aria-hidden="true">
      <span className="dot-field-ambient" />
    </div>
  );
}

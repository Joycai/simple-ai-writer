  // Paint, gradients and clipping share the sandbox coordinate system.
  /**
   * Average the colour stops of a gradient.
   *
   * OOXML has gradient fills but pptxgenjs does not expose them, and a
   * gradient panel dropped entirely would leave white holes where the design
   * had colour. The average keeps the page's weight and colour family; the
   * caller records it as a degradation so the author is told rather than
   * discovering it in front of a client.
   */
  function averageColor(cssImage) {
    var found = cssImage.match(/rgba?\([^)]*\)|#[0-9a-fA-F]{3,8}|\btransparent\b/g);
    if (!found || !found.length) return null;
    var probe = document.createElement("span");
    document.body.appendChild(probe);
    var r = 0, g = 0, b = 0, n = 0, a = 0, stops = 0;
    for (var i = 0; i < found.length; i++) {
      probe.style.color = "";
      probe.style.color = found[i];
      var parts = getComputedStyle(probe).color.match(/[\d.]+/g);
      if (!parts) continue;
      var alpha = parts[3] === undefined ? 1 : parseFloat(parts[3]);
      a += alpha; stops++;
      // A fully transparent stop contributes position and opacity, not hue:
      // averaging its rgb would drag a fade-to-nothing towards black.
      if (alpha === 0) continue;
      r += parseFloat(parts[0]); g += parseFloat(parts[1]); b += parseFloat(parts[2]); n++;
    }
    document.body.removeChild(probe);
    if (!n || !stops) return null;
    return (
      "rgba(" + Math.round(r / n) + ", " + Math.round(g / n) + ", " + Math.round(b / n) +
      ", " + Math.round((a / stops) * 1000) / 1000 + ")"
    );
  }

  /**
   * Split a CSS list on its top-level commas.
   *
   * `rgba(0, 0, 0, .35) 0 18px 40px` is one value containing three commas, so
   * splitting on every comma turns one shadow into four fragments of nonsense.
   */
  function splitOutsideParens(text) {
    var parts = [];
    var depth = 0;
    var start = 0;
    for (var i = 0; i < text.length; i++) {
      var ch = text.charAt(i);
      if (ch === "(") depth++;
      else if (ch === ")") depth--;
      else if (ch === "," && depth === 0) {
        parts.push(text.slice(start, i));
        start = i + 1;
      }
    }
    parts.push(text.slice(start));
    return parts;
  }

  /**
   * The page's drop shadow, in the polar form OOXML wants.
   *
   * CSS states an offset vector; PowerPoint states a distance and a direction.
   * The angle is the same number in both once you remember CSS's y grows
   * downwards, which is also the direction OOXML measures clockwise from.
   *
   * Only the first of a stack: CSS composes any number of shadows, PowerPoint
   * has one. `spread` has no OOXML counterpart and is dropped — a shadow
   * slightly the wrong size is not in the same class of wrong as no shadow,
   * which is what a card with an elevation of 40px used to arrive as.
   */
  function shadowOf(style) {
    var raw = String(style.boxShadow || "");
    if (!raw || raw === "none") return null;
    var first = splitOutsideParens(raw)[0];
    var lengths = first.match(/-?[\d.]+px/g);
    if (!lengths || lengths.length < 2) return null;
    var dx = parseFloat(lengths[0]);
    var dy = parseFloat(lengths[1]);
    var blur = lengths.length > 2 ? parseFloat(lengths[2]) : 0;
    if (!dx && !dy && !blur) return null;
    var colour = first.match(/rgba?\([^)]*\)|#[0-9a-fA-F]{3,8}/);
    return {
      inset: /(^|\s)inset(\s|$)/.test(first),
      offsetPx: Math.sqrt(dx * dx + dy * dy),
      angle: (((Math.atan2(dy, dx) * 180) / Math.PI) % 360 + 360) % 360,
      blurPx: blur,
      color: colour ? colour[0] : "rgba(0, 0, 0, 0.5)",
    };
  }

  /** Overflow values that cut their contents off. */
  var CLIPPING_OVERFLOW = ["hidden", "clip", "auto", "scroll"];

  /** The visible part of `rect`, or null when an ancestor's overflow hides it all. */
  function clipRect(rect, clip) {
    if (!clip) return rect;
    var left = Math.max(rect.left, clip.left);
    var top = Math.max(rect.top, clip.top);
    var right = Math.min(rect.left + rect.width, clip.left + clip.width);
    var bottom = Math.min(rect.top + rect.height, clip.top + clip.height);
    if (right - left < 0.5 || bottom - top < 0.5) return null;
    return { left: left, top: top, width: right - left, height: bottom - top };
  }

  /**
   * The clip an element imposes on its descendants.
   *
   * A generated deck decorates with big blurred circles parked half outside
   * their card; the page cuts them at the card's edge and PowerPoint, which
   * has no clipping, drew the whole circle across everything next to it.
   */
  function clipFor(style, rect, current) {
    if (
      CLIPPING_OVERFLOW.indexOf(style.overflowX) < 0 &&
      CLIPPING_OVERFLOW.indexOf(style.overflowY) < 0
    ) {
      return current;
    }
    var box = {
      left: rect.left + (parseFloat(style.borderLeftWidth) || 0),
      top: rect.top + (parseFloat(style.borderTopWidth) || 0),
      width:
        rect.width - (parseFloat(style.borderLeftWidth) || 0) - (parseFloat(style.borderRightWidth) || 0),
      height:
        rect.height - (parseFloat(style.borderTopWidth) || 0) - (parseFloat(style.borderBottomWidth) || 0),
    };
    // Nested clips that miss each other leave nothing visible at all.
    return clipRect(box, current) || { left: 0, top: 0, width: 0, height: 0 };
  }

  /** `to <side>` in the degrees CSS would have written. */
  var SIDE_ANGLES = { "to top": 0, "to right": 90, "to bottom": 180, "to left": 270 };

  /** How wide a rasterized gradient gets. Smooth by nature, so it upscales cleanly. */
  var GRADIENT_MAX_PX = 192;

  /**
   * A `linear-gradient(…)` broken into an angle and colour stops.
   *
   * Null for anything else — radial, conic, repeating, a stack of several, a
   * stop positioned in px, a corner keyword whose angle depends on the box.
   * Those keep the old average-colour behaviour, which is reported to the
   * author as a degradation; this path is the one that no longer needs to be.
   */
  function parseLinearGradient(image) {
    if (splitOutsideParens(image).length > 1) return null;
    var body = image.match(/^linear-gradient\((.*)\)$/);
    if (!body) return null;
    var parts = splitOutsideParens(body[1]);
    var angle = 180;
    var head = parts[0].trim();
    if (/^-?[\d.]+deg$/.test(head)) {
      angle = parseFloat(head);
      parts.shift();
    } else if (/^to\s/.test(head)) {
      angle = SIDE_ANGLES[head.replace(/\s+/g, " ")];
      if (angle === undefined) return null;
      parts.shift();
    } else if (/^(-?[\d.]+(rad|turn|grad)|in\s)/.test(head)) {
      return null;
    }
    var stops = [];
    for (var i = 0; i < parts.length; i++) {
      var text = parts[i].trim();
      var colour = text.match(/^(rgba?\([^)]*\)|#[0-9a-fA-F]{3,8}|[a-zA-Z]+)/);
      if (!colour) return null;
      var rest = text.slice(colour[0].length).trim();
      if (rest && !/^-?[\d.]+%$/.test(rest)) return null;
      stops.push({ color: colour[0], at: rest ? parseFloat(rest) / 100 : null });
    }
    if (stops.length < 2) return null;
    return { angle: angle, stops: spreadStops(stops) };
  }

  /** CSS fills in the positions a gradient leaves out: ends pinned, gaps even. */
  function spreadStops(stops) {
    if (stops[0].at === null) stops[0].at = 0;
    if (stops[stops.length - 1].at === null) stops[stops.length - 1].at = 1;
    for (var i = 1; i < stops.length - 1; i++) {
      if (stops[i].at !== null) continue;
      var next = i;
      while (stops[next].at === null) next++;
      var from = stops[i - 1].at;
      var step = (stops[next].at - from) / (next - i + 1);
      for (var j = i; j < next; j++) stops[j].at = from + step * (j - i + 1);
    }
    // A stop may not sit before the one in front of it.
    for (var k = 1; k < stops.length; k++) {
      stops[k].at = Math.min(1, Math.max(stops[k].at, stops[k - 1].at));
    }
    return stops;
  }

  /**
   * Paint a linear gradient into a PNG the size of the element.
   *
   * pptxgenjs exposes no gradient fill, and the average colour it used to fall
   * back to flattens exactly the panels a generated deck leans on hardest. A
   * picture is not editable the way a fill is, but it is what the page showed.
   *
   * Small on purpose: a gradient carries no detail, so a 640px raster upscales
   * to a full-bleed slide background without anything to see — and thirty of
   * them at slide resolution would be most of the file.
   */
  function rasterizeGradient(parsed, rect, radius, visible) {
    try {
      // `visible` is what an ancestor's overflow leaves of the element. The
      // gradient's geometry and its rounded corners still belong to the *full*
      // box, so the whole thing is painted and the canvas simply covers the
      // visible window of it — a picture cannot be clipped once it is in the
      // deck, and this one is ours to draw at whatever size we like.
      var box = visible || rect;
      var scale = Math.min(1, GRADIENT_MAX_PX / Math.max(rect.width, rect.height, 1));
      var canvas = document.createElement("canvas");
      canvas.width = Math.max(1, Math.round(box.width * scale));
      canvas.height = Math.max(1, Math.round(box.height * scale));
      var ctx = canvas.getContext("2d");
      ctx.translate(-(box.left - rect.left) * scale, -(box.top - rect.top) * scale);
      var width = rect.width * scale;
      var height = rect.height * scale;
      if (radius) clipRoundRect(ctx, width, height, radius * scale);
      // CSS measures from "up", clockwise; the unit vector in a y-down space.
      var radians = (parsed.angle * Math.PI) / 180;
      var ux = Math.sin(radians);
      var uy = -Math.cos(radians);
      var length = Math.abs(width * ux) + Math.abs(height * uy);
      var gradient = ctx.createLinearGradient(
        width / 2 - (ux * length) / 2, height / 2 - (uy * length) / 2,
        width / 2 + (ux * length) / 2, height / 2 + (uy * length) / 2,
      );
      for (var i = 0; i < parsed.stops.length; i++) {
        gradient.addColorStop(parsed.stops[i].at, parsed.stops[i].color);
      }
      ctx.fillStyle = gradient;
      ctx.fillRect(0, 0, width, height);
      return canvas.toDataURL("image/png");
    } catch (e) {
      return null;
    }
  }

  /** Is this computed colour invisible? */
  function isTransparent(css) {
    if (!css) return true;
    var value = String(css).trim().toLowerCase();
    if (value === "transparent" || value === "none") return true;
    var inside = value.match(/^rgba?\(([^)]*)\)$/);
    if (!inside) return false;
    var parts = inside[1].split(/[\s,/]+/).filter(Boolean);
    return parts.length > 3 && parseFloat(parts[3]) === 0;
  }

  /**
   * Is this element's background painted *inside its own glyphs*?
   *
   * `background-clip: text` with a transparent text fill is how a page writes
   * a gradient heading. Measured naively the element reports a gradient
   * background like any other box, so the exporter laid a solid coloured bar
   * the full width of the heading across the slide — while the words
   * themselves, whose fill is transparent, came out in the inherited colour.
   * Both halves of that are wrong and neither raises anything.
   */
  function clipsBackgroundToText(style) {
    var clip =
      style.getPropertyValue("background-clip") ||
      style.getPropertyValue("-webkit-background-clip");
    return String(clip || "").indexOf("text") >= 0;
  }

  /** How far up to look for the gradient a `background-clip: text` run is painted with. */
  var MAX_CLIP_ANCESTORS = 6;

  /** The colour a gradient-filled heading averages to, or null if this is not one. */
  function gradientTextColor(el) {
    var node = el;
    for (var i = 0; node && node.nodeType === 1 && i < MAX_CLIP_ANCESTORS; i++) {
      var style = getComputedStyle(node);
      if (clipsBackgroundToText(style)) {
        var image = style.backgroundImage;
        if (image && image !== "none") {
          var average = averageColor(image);
          if (average) return average;
        }
        if (!isTransparent(style.backgroundColor)) return style.backgroundColor;
      }
      node = node.parentElement;
    }
    return null;
  }

  /**
   * The colour a run of text is actually painted in.
   *
   * `-webkit-text-fill-color` overrides `color` where both are set, and its
   * computed value is `color` where it is not — so reading it first is right
   * in every case and only differs for the gradient-heading idiom, where it is
   * transparent and the colour has to come from the clipped background.
   */
  function paintedColor(el, style) {
    var fill = style.getPropertyValue("-webkit-text-fill-color");
    if (fill && !isTransparent(fill)) return fill;
    if (fill && isTransparent(fill)) {
      var gradient = gradientTextColor(el);
      if (gradient) return gradient;
    }
    return style.color;
  }

  /**
   * One component of a computed `transform-origin`, in px.
   *
   * Falling back on a falsy `parseFloat` would take `0px` — which is exactly
   * what `transform-origin: left top` computes to — for a missing value and
   * rotate the element about its centre instead of its corner, landing it
   * about half its own diagonal away from where the page drew it.
   */
  function originLength(value, size) {
    var n = parseFloat(value);
    return isFinite(n) ? n : size / 2;
  }

  function lengthPx(value, base) {
    var n = parseFloat(value);
    if (!isFinite(n)) return 0;
    return String(value).indexOf("%") >= 0 ? (n / 100) * base : n;
  }

  /**
   * The corner radius in px, with percentages resolved against the box.
   *
   * `getComputedStyle` hands back a percentage radius in the unit it was
   * written in, so `border-radius: 50%` reads as `"50%"` and `parseFloat` turns
   * a circle into a 50px rounded corner. Nothing reports it: the shape simply
   * arrives as a squircle.
   */
  function resolveRadius(style, rect) {
    var raw = String(style.borderTopLeftRadius || "").trim();
    if (!raw) return 0;
    var axes = raw.split(/\s+/);
    // OOXML has one radius per shape, so an elliptical corner takes its tighter axis.
    return Math.min(lengthPx(axes[0], rect.width), lengthPx(axes[1] || axes[0], rect.height));
  }

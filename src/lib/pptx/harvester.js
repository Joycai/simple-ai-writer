/**
 * The layout harvester — the only code in this app that runs inside the
 * sandboxed preview iframe.
 *
 * It exists because the webview has already done the hard part. Turning HTML
 * into slides does not require reimplementing CSS: the browser has laid the
 * page out, and `getBoundingClientRect` will say exactly where every box and
 * every line of text ended up. This file asks those questions and posts the
 * answers back; every judgement about what the answers *mean* lives in
 * `deck.ts`, which is testable.
 *
 * Constraints that shape the code:
 *
 * - **Another realm.** The frame is `blob:` + `sandbox="allow-scripts"` with no
 *   `allow-same-origin` (see HtmlPreview), so the app cannot reach in and this
 *   cannot reach out except by `postMessage`. That isolation is the security
 *   model and is not negotiable: nothing here is allowed to import from the
 *   app, and the app never executes the page's own scripts.
 * - **Plain ES5-ish JavaScript**, injected as text (`?raw`). No TypeScript, no
 *   modules, no build step — it has to survive being pasted into a document
 *   this app did not write.
 * - **Untested by the suite.** jsdom has no layout engine, so every
 *   `getBoundingClientRect` there returns zeros and a unit test would only
 *   prove the mock works. This file is therefore kept as dumb as possible —
 *   measure and classify, decide nothing — and verified against real pages.
 */

(function () {
  /**
   * This run's one-time token, read from the script tag's own attribute.
   *
   * Not substituted into the source, because the source's **bytes** are what
   * the app's CSP allows: `script-src` carries a `sha256-` of exactly this
   * file, which is what lets it run inside a frame where the page's own
   * inline scripts cannot (see harvest.ts). A nonce spliced into the text
   * would change the hash on every run and nothing would execute at all.
   * Attributes are not covered by the hash, so they are where per-run data
   * has to travel.
   */
  var NONCE = (document.currentScript && document.currentScript.getAttribute("data-nonce")) || "";

  /** Selectors tried in order; the first that matches anything wins. */
  var SLIDE_SELECTORS = ["[data-slide]", "section.slide", ".slide", "section", "article"];

  /** Rasterized pictures are drawn at this multiple for a crisp result. */
  var RASTER_SCALE = 2;

  /** Text smaller than this is a layout artefact rather than content. */
  var MIN_FONT_PX = 1;

  function slideRoots() {
    for (var i = 0; i < SLIDE_SELECTORS.length; i++) {
      var found = document.querySelectorAll(SLIDE_SELECTORS[i]);
      if (found.length) return Array.prototype.slice.call(found);
    }
    // A page with no sections at all is one slide: the body.
    return [document.body];
  }

  function isHidden(el, style) {
    return (
      style.visibility === "hidden" ||
      style.display === "none" ||
      parseFloat(style.opacity || "1") === 0 ||
      el.hasAttribute("data-pptx-skip")
    );
  }

  /** Does this element paint a background or a border of its own? */
  function paints(style) {
    var bg = style.backgroundColor;
    var opaque = bg && bg !== "transparent" && !/rgba\(\s*0\s*,\s*0\s*,\s*0\s*,\s*0\s*\)/.test(bg);
    var borderWidth = Math.max(
      parseFloat(style.borderTopWidth) || 0,
      parseFloat(style.borderRightWidth) || 0,
      parseFloat(style.borderBottomWidth) || 0,
      parseFloat(style.borderLeftWidth) || 0,
    );
    var borderVisible = borderWidth > 0 && style.borderTopStyle !== "none";
    return { fill: opaque ? bg : null, borderWidth: borderVisible ? borderWidth : 0 };
  }

  /* PAINT */

  function firstFamily(fontFamily) {
    if (!fontFamily) return undefined;
    return fontFamily.split(",")[0].replace(/^\s*["']|["']\s*$/g, "").trim() || undefined;
  }

  function transformText(text, style) {
    switch (style.textTransform) {
      case "uppercase": return text.toUpperCase();
      case "lowercase": return text.toLowerCase();
      case "capitalize": return text.replace(/\b\w/g, function (c) { return c.toUpperCase(); });
      default: return text;
    }
  }

  /**
   * The list marker in front of a `<li>`, and how much room it takes.
   *
   * The marker is not a text node — it is drawn by the browser outside the
   * item's own box — so a bulleted list harvested naively arrives in PowerPoint
   * as a stack of unbulleted lines, which is the one thing a deck's audience
   * would notice immediately. It is emitted as literal text (rather than as a
   * PowerPoint bullet) because that way the glyph stays exactly where the page
   * put it: the box is widened leftwards by the marker's measured width, so
   * nothing else on the slide shifts.
   */
  /** How far above a text node its list item may sit. */
  var MAX_MARKER_ANCESTORS = 4;

  /**
   * The list item whose marker belongs in front of this text, or null.
   *
   * The marker is drawn by the browser on the *item*, but the text carrying it
   * is often a level down — `<li><span>…</span></li>` is what a generated deck
   * writes about half the time. Asking the span whether it is a list item
   * answered no, so that one bullet went missing while its siblings kept
   * theirs, and the line lost the marker's width of indent with it.
   *
   * Claimed once per item, so a two-paragraph `<li>` gets one bullet.
   */
  function listItemFor(el) {
    var node = el;
    for (var i = 0; node && node.nodeType === 1 && i < MAX_MARKER_ANCESTORS; i++) {
      var style = getComputedStyle(node);
      if (style.display.indexOf("list-item") >= 0) {
        if (node.sawListMarked) return null;
        node.sawListMarked = true;
        return { el: node, style: style };
      }
      node = node.parentElement;
    }
    return null;
  }

  function markerFor(el, style) {
    if (style.display.indexOf("list-item") < 0) return null;
    if (style.listStyleType === "none") return null;
    var text = /^(decimal|lower|upper)/.test(style.listStyleType) ? null : "• ";
    if (!text) {
      // An ordered list needs its own number, which only the marker knows.
      var index = 1;
      var sibling = el;
      while ((sibling = sibling.previousElementSibling)) index++;
      text = index + ". ";
    }
    var probe = document.createElement("span");
    probe.style.cssText = "position:absolute;visibility:hidden;white-space:pre";
    probe.style.font = style.font || (style.fontSize + " " + style.fontFamily);
    probe.textContent = text;
    document.body.appendChild(probe);
    var width = probe.getBoundingClientRect().width;
    document.body.removeChild(probe);
    return { text: text, width: width };
  }

  /** Does this element directly contain text worth emitting? */
  function hasOwnText(el) {
    for (var i = 0; i < el.childNodes.length; i++) {
      var node = el.childNodes[i];
      if (node.nodeType === 3 && node.nodeValue && node.nodeValue.trim()) return true;
    }
    return false;
  }

  /**
   * Flatten an element's inline content into formatting runs.
   *
   * Run-level rather than element-level so a `<strong>` mid-sentence survives
   * as bold text in one PowerPoint paragraph instead of becoming a second text
   * box positioned next to the first.
   */
  /** Display values that start their own line. `inline-block` and friends do not. */
  var BLOCK_DISPLAYS = [
    "block", "flow-root", "list-item", "flex", "grid",
    "table", "table-row", "table-cell", "table-caption",
  ];

  function isBlockLevel(style) {
    return BLOCK_DISPLAYS.indexOf(style.display) >= 0;
  }

  function collectRuns(el) {
    var runs = [];

    /**
     * End the current line.
     *
     * A `<br>` used to become a space, and a block-level child contributed no
     * break at all — so a two-line heading arrived as one long line, and a
     * `<div class="stat">92<span>%</span><div>增长</div></div>` arrived as
     * `92%增长` in a single box with three font sizes in it.
     */
    function breakLine() {
      if (runs.length) runs[runs.length - 1].breakAfter = true;
    }

    (function walk(node) {
      for (var i = 0; i < node.childNodes.length; i++) {
        var child = node.childNodes[i];
        if (child.nodeType === 3) {
          var raw = child.nodeValue.replace(/\s+/g, " ");
          if (!raw.trim()) {
            // Whitespace between inline elements is real spacing, but leading
            // and trailing whitespace is just source formatting — and a space
            // after a line has ended is neither.
            var last = runs.length ? runs[runs.length - 1] : null;
            if (last && !last.breakAfter && raw === " ") last.text += " ";
            continue;
          }
          var parent = child.parentElement || el;
          var style = getComputedStyle(parent);
          var size = parseFloat(style.fontSize) || 0;
          if (size < MIN_FONT_PX) continue;
          var spacing = parseFloat(style.letterSpacing);
          runs.push({
            text: transformText(raw, style),
            bold: parseInt(style.fontWeight, 10) >= 600,
            italic: style.fontStyle === "italic",
            underline: (style.textDecorationLine || style.textDecoration || "").indexOf("underline") >= 0,
            color: paintedColor(parent, style),
            sizePx: size,
            // The box was measured *with* the tracking, so leaving it behind
            // draws the words narrower than the box they were measured into.
            spacingPx: isFinite(spacing) && spacing ? spacing : undefined,
            font: firstFamily(style.fontFamily),
          });
        } else if (child.nodeType === 1) {
          var childStyle = getComputedStyle(child);
          if (isHidden(child, childStyle)) continue;
          if (child.tagName === "BR") {
            breakLine();
            continue;
          }
          var block = isBlockLevel(childStyle);
          if (block) breakLine();
          walk(child);
          if (block) breakLine();
        }
      }
    })(el);

    // A break on the last run is a blank line at the end of the shape.
    if (runs.length) runs[runs.length - 1].breakAfter = undefined;
    return runs;
  }

  /**
   * The tight box around an element's text, and how many lines it took.
   *
   * A Range rather than the element's own rect: a heading inside a flex
   * container that centres it has an element box the width of the container
   * and text sitting somewhere in the middle of it. PowerPoint would then be
   * told to put a left-aligned text box where the *container* is. The range
   * measures the glyphs.
   */
  function textBox(el) {
    var range = document.createRange();
    range.selectNodeContents(el);
    var box = range.getBoundingClientRect();
    var rects = range.getClientRects();
    var lines = 0;
    var lastTop = null;
    for (var i = 0; i < rects.length; i++) {
      if (rects[i].width === 0 && rects[i].height === 0) continue;
      // Client rects come one per line fragment, so inline children split a
      // line into several — count distinct baselines, not fragments.
      if (lastTop === null || Math.abs(rects[i].top - lastTop) > 1) {
        lines++;
        lastTop = rects[i].top;
      }
    }
    range.detach && range.detach();
    return { box: box, lines: Math.max(1, lines) };
  }

  /* IMAGES */

  /**
   * The clockwise angle of a transform that is *only* a rotation, else 0.
   *
   * Only a pure rotation, because the fix below measures the element with its
   * transform switched off: for a rotation that is exactly right (transforms
   * do not affect layout, so the untransformed rect is the element's real
   * box), while for a `translate(-50%, -50%)` it would report the element
   * somewhere the page never drew it. A scale or a skew is left alone for the
   * same reason — the old bounding-box behaviour is wrong, but wrong in a way
   * that at least covers the right area.
   */
  function pureRotation(style) {
    var matrix = String(style.transform || "");
    var inside = matrix.match(/^matrix\(([^)]+)\)$/);
    if (!inside) return 0;
    var n = inside[1].split(",");
    var a = parseFloat(n[0]), b = parseFloat(n[1]), c = parseFloat(n[2]), d = parseFloat(n[3]);
    var e = parseFloat(n[4]), f = parseFloat(n[5]);
    if (Math.abs(e) > 0.5 || Math.abs(f) > 0.5) return 0;
    if (Math.abs(Math.sqrt(a * a + b * b) - 1) > 0.01) return 0;
    if (Math.abs(a - d) > 0.01 || Math.abs(b + c) > 0.01) return 0;
    var degrees = (Math.atan2(b, a) * 180) / Math.PI;
    if (Math.abs(degrees) < 0.1) return 0;
    return (degrees % 360 + 360) % 360;
  }

  /**
   * Rotate the blocks a rotated subtree produced, about the point the page
   * rotated them about.
   *
   * PowerPoint turns each shape about its own centre, so reproducing a rotated
   * group means moving every shape's centre to where the rotation put it and
   * then turning it in place — which composes to exactly the same picture.
   * Innermost span first, so a rotation inside a rotation still lands right.
   */
  function applyRotations(blocks, spans) {
    for (var i = spans.length - 1; i >= 0; i--) {
      var span = spans[i];
      var radians = (span.angle * Math.PI) / 180;
      var cos = Math.cos(radians), sin = Math.sin(radians);
      for (var j = span.from; j < span.to; j++) {
        var block = blocks[j];
        if (!block) continue;
        var dx = block.x + block.w / 2 - span.cx;
        var dy = block.y + block.h / 2 - span.cy;
        block.x = span.cx + dx * cos - dy * sin - block.w / 2;
        block.y = span.cy + dx * sin + dy * cos - block.h / 2;
        block.rotate = ((block.rotate || 0) + span.angle) % 360;
      }
    }
  }

  function harvestSlide(root) {
    var origin = root.getBoundingClientRect();
    var blocks = [];
    var degraded = [];
    var pending = [];
    var rotations = [];

    /**
     * Hold a place in paint order for a block that is not ready yet.
     *
     * Pictures are rasterized asynchronously, so pushing each one when its
     * promise settled put *every* picture after everything the walk had found
     * — and later shapes are the ones on top in PowerPoint. A slide with a
     * full-bleed background photo exported with its entire text buried under
     * it. The slot is taken during the walk, in DOM order, and filled in when
     * the bytes arrive.
     */
    function reserve() {
      blocks.push(null);
      return blocks.length - 1;
    }

    function place(slot, block, rect) {
      block.x = rect.left - origin.left;
      block.y = rect.top - origin.top;
      block.w = rect.width;
      block.h = rect.height;
      blocks[slot] = block;
    }

    /**
     * Emit a block, cut down to what an ancestor's overflow leaves visible.
     *
     * Only a painted box takes the intersection as its own: cropping a text
     * box would make PowerPoint reflow it, and cropping a picture's frame
     * would squash the picture rather than cut it. Those are kept whole, or
     * dropped when nothing of them shows at all.
     */
    function push(block, rect, clip) {
      var visible = clipRect(rect, clip);
      if (!visible) return;
      place(reserve(), block, block.kind === "rect" ? visible : rect);
    }

    /**
     * Measure a rotated element the way it was laid out, then rotate the
     * result back.
     *
     * `getBoundingClientRect` on a rotated element is the *axis-aligned box
     * around* it: wider and taller than the element, and with the angle gone.
     * A rotated badge therefore exported upright inside an oversized pill.
     * Switching the transform off restores the layout box exactly — transforms
     * never affected layout — so the subtree measures normally and every block
     * it produced is turned afterwards, about the page's own transform-origin.
     */
    function walk(el, insideText, alpha, clip) {
      var style = getComputedStyle(el);
      if (isHidden(el, style)) return;
      var own = parseFloat(style.opacity);
      var opacity = alpha * (isFinite(own) ? own : 1);
      var angle = pureRotation(style);
      if (!angle) {
        measure(el, style, insideText, opacity, clip);
        return;
      }
      var inline = el.style.getPropertyValue("transform");
      var priority = el.style.getPropertyPriority("transform");
      el.style.setProperty("transform", "none", "important");
      var flat = el.getBoundingClientRect();
      var pivot = String(style.transformOrigin || "").split(" ");
      var from = blocks.length;
      // No clip inside: the rect an ancestor clips with is in page
      // coordinates, and everything under here is being measured unrotated.
      measure(el, style, insideText, opacity, null);
      rotations.push({
        from: from,
        to: blocks.length,
        angle: angle,
        cx: flat.left - origin.left + originLength(pivot[0], flat.width),
        cy: flat.top - origin.top + originLength(pivot[1], flat.height),
      });
      if (inline) el.style.setProperty("transform", inline, priority);
      else el.style.removeProperty("transform");
    }

    function measure(el, style, insideText, opacity, clip) {
      var rect = el.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;

      var tag = el.tagName;

      if (tag === "IMG") {
        var imgRect = rect;
        if (!clipRect(imgRect, clip)) return;
        var imgSlot = reserve();
        pending.push(
          rasterizeImg(el, imgRect, style).then(function (data) {
            if (data) place(imgSlot, { kind: "image", data: data, opacity: opacity }, imgRect);
            else degraded.push("a picture could not be embedded (" + (el.getAttribute("alt") || el.src.slice(0, 40)) + ")");
          }),
        );
        return;
      }

      if (tag === "svg" || tag === "SVG") {
        var svgRect = rect;
        // A CSS background on the <svg> element paints in the page but is not
        // part of the SVG document, so it would vanish on rasterization —
        // emit it as its own rectangle underneath.
        var svgPaint = paints(style);
        if (svgPaint.fill || svgPaint.borderWidth) {
          push(
            {
              kind: "rect",
              fill: svgPaint.fill || undefined,
              line: svgPaint.borderWidth
                ? { color: style.borderTopColor, widthPx: svgPaint.borderWidth }
                : undefined,
              radiusPx: resolveRadius(style, svgRect),
              shadow: shadowOf(style),
              opacity: opacity,
            },
            svgRect,
            clip,
          );
        }
        if (!clipRect(svgRect, clip)) return;
        var svgSlot = reserve();
        pending.push(
          rasterizeSvg(el, svgRect).then(function (data) {
            if (data) place(svgSlot, { kind: "image", data: data, opacity: opacity }, svgRect);
            else degraded.push("an inline SVG could not be rasterized");
          }),
        );
        return;
      }

      if (tag === "CANVAS") {
        try {
          push({ kind: "image", data: el.toDataURL("image/png"), opacity: opacity }, rect, clip);
        } catch (e) {
          degraded.push("a <canvas> could not be read");
        }
        return;
      }

      // The slide root itself contributes its background, nothing else.
      var paint = paints(style);
      var fill = paint.fill;
      var radius = resolveRadius(style, rect);
      var shadow = shadowOf(style);
      var visible = clipRect(rect, clip);
      var hasBackgroundImage = style.backgroundImage && style.backgroundImage !== "none";
      var gradient = null;
      if (clipsBackgroundToText(style)) {
        // Painted inside the glyphs, not behind them. The colour is not lost:
        // collectRuns picks it up through paintedColor.
        fill = null;
        if (hasBackgroundImage) degraded.push("a gradient-filled heading became a solid colour");
      } else if (hasBackgroundImage) {
        var linear = visible ? parseLinearGradient(style.backgroundImage) : null;
        gradient = linear ? rasterizeGradient(linear, rect, radius, visible) : null;
        if (!gradient) {
          var average = averageColor(style.backgroundImage);
          if (average) {
            fill = average;
            degraded.push("a gradient/image background became a solid colour");
          } else {
            degraded.push("a background image was dropped");
          }
        }
      }
      if (gradient) {
        // Three layers where a fill would have been one, because a picture
        // sits *between* the other two: CSS paints `background-color` under
        // the gradient (dropping it leaves a frosted panel with nothing behind
        // it) and the border over it. The shadow travels with the picture —
        // it is the layer that is actually filled, and a border-only rectangle
        // casts its shadow from the outline, drawing a hairline instead of the
        // panel's elevation. Faithful, so nothing here is reported as a
        // degradation — but it is a picture, not a colour the author can
        // change in PowerPoint.
        if (fill) {
          push({ kind: "rect", fill: fill, radiusPx: radius, opacity: opacity }, rect, clip);
        }
        push({ kind: "image", data: gradient, shadow: shadow, opacity: opacity }, visible, clip);
        if (paint.borderWidth) {
          push(
            {
              kind: "rect",
              line: { color: style.borderTopColor, widthPx: paint.borderWidth },
              radiusPx: radius,
              opacity: opacity,
            },
            rect,
            clip,
          );
        }
      } else if (fill || paint.borderWidth) {
        push(
          {
            kind: "rect",
            fill: fill || undefined,
            line: paint.borderWidth
              ? { color: style.borderTopColor, widthPx: paint.borderWidth }
              : undefined,
            radiusPx: radius,
            shadow: shadow,
            opacity: opacity,
          },
          rect,
          clip,
        );
      }

      var ownText = !insideText && hasOwnText(el);
      if (ownText) {
        var measured = textBox(el);
        var runs = collectRuns(el);
        if (runs.length && measured.box.width > 0) {
          var box = measured.box;
          var item = listItemFor(el);
          var marker = item ? markerFor(item.el, item.style) : null;
          if (marker && runs.length) {
            runs[0] = {
              text: marker.text + runs[0].text,
              bold: runs[0].bold,
              italic: runs[0].italic,
              underline: runs[0].underline,
              color: runs[0].color,
              sizePx: runs[0].sizePx,
              spacingPx: runs[0].spacingPx,
              breakAfter: runs[0].breakAfter,
              font: runs[0].font,
            };
            box = {
              left: box.left - marker.width,
              top: box.top,
              width: box.width + marker.width,
              height: box.height,
            };
          }
          // `normal` has no number to read, so the browser's own answer —
          // the height it actually used per line — stands in for it.
          var lineHeight = parseFloat(style.lineHeight);
          push(
            {
              kind: "text",
              runs: runs,
              align: normalizeAlign(style.textAlign, style.direction),
              lines: measured.lines,
              lineHeightPx:
                isFinite(lineHeight) && lineHeight > 0
                  ? lineHeight
                  : measured.box.height / measured.lines,
              opacity: opacity,
            },
            box,
            clip,
          );
        }
      }

      // The slide's own overflow is left to PowerPoint, which cuts at the
      // slide edge anyway — clipping there would only turn a decorative circle
      // hanging off the corner into a rounded rectangle sitting in it.
      var childClip = el === root ? clip : clipFor(style, rect, clip);
      for (var i = 0; i < el.children.length; i++) {
        walk(el.children[i], insideText || ownText, opacity, childClip);
      }
    }

    walk(root, false, 1, null);

    return Promise.all(pending).then(function () {
      // Before the nulls are dropped: the spans are index ranges into this
      // array, and a picture that failed still occupies its slot.
      applyRotations(blocks, rotations);
      // Slots whose picture never arrived stay null; they were reported as
      // degraded when that happened.
      return {
        blocks: blocks.filter(function (block) { return block; }),
        degraded: unique(degraded),
      };
    });
  }

  function normalizeAlign(align, direction) {
    switch (align) {
      case "center": return "center";
      case "right": return "right";
      case "justify": return "justify";
      case "end": return direction === "rtl" ? "left" : "right";
      case "start": return direction === "rtl" ? "right" : "left";
      default: return "left";
    }
  }

  function unique(list) {
    var seen = {};
    var out = [];
    for (var i = 0; i < list.length; i++) {
      if (seen[list[i]]) continue;
      seen[list[i]] = true;
      out.push(list[i]);
    }
    return out;
  }

  function send(payload) {
    payload.type = "saw-pptx-harvest";
    payload.nonce = NONCE;
    parent.postMessage(payload, "*");
  }

  function hasBox(el) {
    var r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  }

  /** A slide that would be skipped or measure as nothing if harvested as-is. */
  function needsReveal(el) {
    return isHidden(el, getComputedStyle(el)) || !hasBox(el);
  }

  function classesOf(el) {
    return (el.getAttribute("class") || "").split(/\s+/).filter(Boolean);
  }

  /**
   * Snap every transition and animation under `roots` to its end state.
   *
   * Two reasons, one of which is the correctness of everything below: a class
   * flip that starts a 400ms fade reports opacity 0 at the moment it is
   * measured, so a slide revealed by class would still be dropped as hidden.
   * The other is fidelity — an entrance animation on the *shown* slide is
   * otherwise measured 32ms in, with the heading still 20px below where it
   * ends up. Duration zero rather than `none`: a `forwards` animation keeps
   * its end value, which is the page's final look, where `none` would fall
   * back to the pre-animation style.
   */
  function snapMotion(roots) {
    for (var i = 0; i < roots.length; i++) {
      var els = [roots[i]].concat(Array.prototype.slice.call(roots[i].querySelectorAll("*")));
      for (var j = 0; j < els.length; j++) {
        var s = els[j].style;
        if (!s) continue;
        s.setProperty("transition-duration", "0s", "important");
        s.setProperty("transition-delay", "0s", "important");
        s.setProperty("animation-duration", "0s", "important");
        s.setProperty("animation-delay", "0s", "important");
      }
    }
  }

  /**
   * The page's own "current slide" marker: a class that, added on its own to a
   * hidden slide, makes it visible. Found by trying each class the shown slides
   * share on the first hidden one, so a class the shown slide merely happens to
   * carry (`cover`) is not mistaken for the marker and copied onto every page.
   */
  function markerClasses(shown, hidden) {
    if (!shown.length || !hidden.length) return [];
    var probe = hidden[0];
    var found = [];
    var candidates = classesOf(shown[0]);
    for (var i = 0; i < candidates.length; i++) {
      var c = candidates[i];
      var everywhere = true;
      for (var j = 1; j < shown.length && everywhere; j++) {
        if (classesOf(shown[j]).indexOf(c) < 0) everywhere = false;
      }
      if (!everywhere || classesOf(probe).indexOf(c) >= 0) continue;
      probe.classList.add(c);
      if (!needsReveal(probe)) found.push(c);
      probe.classList.remove(c);
    }
    return found;
  }

  /** Inline overrides for what no class explains — a `style.display = "none"` set by script. */
  function forceShown(el, display, size) {
    var style = getComputedStyle(el);
    if (style.display === "none") el.style.setProperty("display", display, "important");
    if (style.visibility === "hidden") el.style.setProperty("visibility", "visible", "important");
    if (parseFloat(style.opacity || "1") === 0) el.style.setProperty("opacity", "1", "important");
    if (hasBox(el)) return;
    el.style.setProperty("transform", "none", "important");
    if (hasBox(el) || !size) return;
    // Collapsed to nothing (`height: 0; overflow: hidden`): give it the box
    // the page gives the slide it does show.
    el.style.setProperty("width", size.width + "px", "important");
    el.style.setProperty("height", size.height + "px", "important");
    el.style.setProperty("max-height", "none", "important");
  }

  /**
   * Put every slide the page is hiding into the state it uses for the one it
   * shows, so all of them can be measured.
   *
   * A generated deck very often arrives as a slideshow rather than a stack: one
   * `<section>` visible and a prev/next script that flips a class
   * (`.slide.active`) or an inline `display`. Harvested as-is, every slide but
   * the current one is `display: none`, has no box, and exports as an empty
   * page — a five-page deck whose .pptx has content on page one. The export is
   * of the page's *content*, not of the state its script left it in.
   *
   * Two mechanisms, because pages hide slides two ways. The page's own marker
   * class is preferred: adding it also runs the *descendant* rules —
   * `.slide:not(.active) h1 { opacity: 0 }` — that a forced `display` on the
   * root would leave in place, giving a visible slide with invisible text.
   * Inline overrides then cover whatever is still hidden or sizeless, which is
   * what a `style.display = "none"` set by script comes down to.
   *
   * A slide the author marked `data-pptx-skip` is left alone — hidden on
   * purpose is a different thing from hidden by a slideshow.
   */
  function revealSlides(roots) {
    if (roots.length < 2) return;
    var shown = [];
    var hidden = [];
    for (var i = 0; i < roots.length; i++) {
      if (roots[i].hasAttribute("data-pptx-skip")) continue;
      (needsReveal(roots[i]) ? hidden : shown).push(roots[i]);
    }
    if (!hidden.length) return;

    var marker = markerClasses(shown, hidden);
    var display = shown.length ? getComputedStyle(shown[0]).display : "block";
    var size = shown.length ? shown[0].getBoundingClientRect() : null;
    for (var j = 0; j < hidden.length; j++) {
      for (var k = 0; k < marker.length; k++) hidden[j].classList.add(marker[k]);
      if (needsReveal(hidden[j])) forceShown(hidden[j], display, size);
    }
  }

  function run() {
    try {
      var roots = slideRoots();
      if (!roots.length) {
        send({ ok: false, error: "no slides found in this page" });
        return;
      }
      snapMotion(roots);
      revealSlides(roots);
      var first = roots[0].getBoundingClientRect();
      if (first.width <= 0 || first.height <= 0) {
        send({ ok: false, error: "the first slide has no size" });
        return;
      }
      Promise.all(roots.map(harvestSlide)).then(
        function (slides) {
          send({
            ok: true,
            deck: {
              canvas: { width: first.width, height: first.height },
              slides: slides,
            },
          });
        },
        function (e) { send({ ok: false, error: String(e) }); },
      );
    } catch (e) {
      send({ ok: false, error: String(e) });
    }
  }

  /**
   * Measure only once everything that affects layout has settled: web fonts
   * shift every text box, and a picture without intrinsic size shifts the
   * boxes around it. The extra tick afterwards gives late script-driven layout
   * (a chart library, a `DOMContentLoaded` handler) a chance to finish.
   *
   * Timers rather than `requestAnimationFrame`, which is what this originally
   * used and why it originally never returned: the export frame is deliberately
   * offscreen and hidden, and a frame that is not being painted has its
   * animation callbacks suspended — the measurement simply never ran. Layout
   * has already happened by `load`; the wait is for fonts, not for a frame.
   *
   * The fallback timer is not belt-and-braces either: `document.fonts.ready`
   * can stay pending in a document whose font requests never settle, and an
   * export that hangs forever is worse than one measured a beat early.
   */
  function whenSettled() {
    var done = false;
    function go() {
      if (done) return;
      done = true;
      run();
    }
    var fonts = document.fonts && document.fonts.ready;
    if (fonts && fonts.then) {
      fonts.then(function () { setTimeout(go, 32); }, function () { setTimeout(go, 32); });
    } else {
      setTimeout(go, 32);
    }
    setTimeout(go, 1500);
  }

  if (document.readyState === "complete") whenSettled();
  else window.addEventListener("load", whenSettled);
})();

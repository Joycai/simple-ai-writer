  // Rasterize in the sandbox, where computed styles and loaded image pixels exist.
  /**
   * SVG properties that decide what a shape looks like, and that a page is
   * free to set from CSS rather than from an attribute.
   *
   * `transform` is deliberately absent: the attribute form is already in the
   * clone, and the computed form is a matrix whose origin rules differ between
   * the CSS and SVG sides — copying it would move things that were fine.
   */
  var SVG_STYLE_PROPS = [
    "fill", "fill-opacity", "fill-rule",
    "stroke", "stroke-width", "stroke-opacity", "stroke-linecap",
    "stroke-linejoin", "stroke-dasharray", "stroke-dashoffset", "stroke-miterlimit",
    "opacity", "color", "visibility", "display",
    "font-family", "font-size", "font-weight", "font-style",
    "text-anchor", "dominant-baseline", "letter-spacing", "word-spacing",
    "marker-start", "marker-mid", "marker-end",
    "clip-path", "mask", "filter", "paint-order",
  ];

  /** Elements one SVG may carry before style inlining gives up on it. */
  var MAX_SVG_NODES = 4000;

  /**
   * Copy the page's computed styling onto the clone, inline.
   *
   * This is the difference between an SVG that survives export and one that
   * arrives solid black. A serialized `<svg>` is a *standalone document*: none
   * of the page's stylesheets follow it, so `.chart rect { fill: … }` and
   * `fill="currentColor"` both fall back to the SVG default, which is black.
   * Reading the computed value resolves stylesheets, inheritance and
   * `currentColor` in one step, and writing it inline makes the clone
   * self-describing.
   *
   * The failure this fixes is silent — the rasterization *succeeds*, it just
   * produces the wrong picture — so there is nothing to report and no error to
   * catch. The only defence is not to create it.
   */
  function inlineComputedStyles(original, clone) {
    var from = [original].concat(Array.prototype.slice.call(original.querySelectorAll("*")));
    var to = [clone].concat(Array.prototype.slice.call(clone.querySelectorAll("*")));
    var count = Math.min(from.length, to.length, MAX_SVG_NODES);
    for (var i = 0; i < count; i++) {
      var computed = getComputedStyle(from[i]);
      var declarations = "";
      for (var p = 0; p < SVG_STYLE_PROPS.length; p++) {
        var value = computed.getPropertyValue(SVG_STYLE_PROPS[p]);
        if (value) declarations += SVG_STYLE_PROPS[p] + ":" + value + ";";
      }
      // Appended, so anything the element already declared inline still wins —
      // and so a `style` attribute the author wrote is never dropped.
      if (declarations) {
        to[i].setAttribute("style", declarations + (to[i].getAttribute("style") || ""));
      }
    }
    return from.length > MAX_SVG_NODES;
  }

  function rasterizeSvg(svg, rect) {
    return new Promise(function (resolve) {
      try {
        var clone = svg.cloneNode(true);
        clone.setAttribute("xmlns", "http://www.w3.org/2000/svg");
        clone.setAttribute("width", String(rect.width));
        clone.setAttribute("height", String(rect.height));
        // Without a viewBox the standalone document has no coordinate system
        // to scale into, so an SVG sized purely by CSS would rasterize at its
        // intrinsic size and land cropped.
        if (!clone.getAttribute("viewBox")) {
          clone.setAttribute("viewBox", "0 0 " + rect.width + " " + rect.height);
        }
        inlineComputedStyles(svg, clone);
        var source = new XMLSerializer().serializeToString(clone);
        var img = new Image();
        img.onload = function () {
          try {
            var canvas = document.createElement("canvas");
            canvas.width = Math.max(1, Math.round(rect.width * RASTER_SCALE));
            canvas.height = Math.max(1, Math.round(rect.height * RASTER_SCALE));
            var ctx = canvas.getContext("2d");
            ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
            resolve(canvas.toDataURL("image/png"));
          } catch (e) {
            resolve(null);
          }
        };
        img.onerror = function () { resolve(null); };
        img.src = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(source);
      } catch (e) {
        resolve(null);
      }
    });
  }

  /** The horizontal/vertical fractions of `object-position`; only percentages are honoured. */
  function objectPosition(style) {
    var parts = String(style.objectPosition || "50% 50%").trim().split(/\s+/);
    function fraction(raw) {
      return raw && raw.indexOf("%") >= 0 ? Math.min(1, Math.max(0, parseFloat(raw) / 100)) : 0.5;
    }
    return { x: fraction(parts[0]), y: fraction(parts[1] || parts[0]) };
  }

  /**
   * How `object-fit` maps the picture's pixels onto its box.
   *
   * Null means "stretch the whole thing to fill the box", which is both the
   * `fill` default and what this used to do unconditionally — so a portrait
   * photo in a landscape frame, cropped on the page by `object-fit: cover`,
   * arrived in PowerPoint squashed instead.
   */
  function fitMapping(img, style, boxW, boxH) {
    var nw = img.naturalWidth || 0;
    var nh = img.naturalHeight || 0;
    var fit = style ? style.objectFit : "fill";
    if (!nw || !nh || !fit || fit === "fill") return null;
    var scale;
    if (fit === "cover") scale = Math.max(boxW / nw, boxH / nh);
    else if (fit === "contain") scale = Math.min(boxW / nw, boxH / nh);
    else if (fit === "none") scale = 1;
    else if (fit === "scale-down") scale = Math.min(1, Math.min(boxW / nw, boxH / nh));
    else return null;
    var sw = Math.min(nw, boxW / scale);
    var sh = Math.min(nh, boxH / scale);
    var drawW = sw * scale;
    var drawH = sh * scale;
    // Already fills the box exactly: nothing to crop or letterbox, so the
    // cheap path stays available.
    if (sw === nw && sh === nh && Math.abs(drawW - boxW) < 0.5 && Math.abs(drawH - boxH) < 0.5) {
      return null;
    }
    var anchor = objectPosition(style);
    return {
      sx: (nw - sw) * anchor.x, sy: (nh - sh) * anchor.y, sw: sw, sh: sh,
      dx: (boxW - drawW) * anchor.x, dy: (boxH - drawH) * anchor.y, dw: drawW, dh: drawH,
    };
  }

  /** Clip the canvas to a rounded rectangle, so a round avatar stays round. */
  function clipRoundRect(ctx, w, h, r) {
    var radius = Math.min(r, w / 2, h / 2);
    if (radius <= 0) return;
    ctx.beginPath();
    ctx.moveTo(radius, 0);
    ctx.arcTo(w, 0, w, h, radius);
    ctx.arcTo(w, h, 0, h, radius);
    ctx.arcTo(0, h, 0, 0, radius);
    ctx.arcTo(0, 0, w, 0, radius);
    ctx.closePath();
    ctx.clip();
  }

  function rasterizeImg(img, rect, style) {
    var src = img.currentSrc || "";
    var mapping = fitMapping(img, style, rect.width, rect.height);
    var radius = style ? resolveRadius(style, rect) : 0;
    // Already self-contained: the app inlines every local picture as a data
    // URL before the frame loads (lib/fs/htmlDoc), so this is the normal path.
    // An SVG is the exception — PowerPoint's support for it is uneven, and a
    // deck that opens with holes in it is worse than one drawn at 2x — so it
    // falls through to the canvas below and arrives as a PNG. So does anything
    // the page crops or rounds: passing those through untouched hands
    // PowerPoint a picture the page never showed.
    if (!mapping && !radius && src.indexOf("data:") === 0 && src.indexOf("data:image/svg") !== 0) {
      return Promise.resolve(src);
    }
    return new Promise(function (resolve) {
      try {
        var canvas = document.createElement("canvas");
        canvas.width = Math.max(1, Math.round(rect.width * RASTER_SCALE));
        canvas.height = Math.max(1, Math.round(rect.height * RASTER_SCALE));
        var ctx = canvas.getContext("2d");
        if (radius) clipRoundRect(ctx, canvas.width, canvas.height, radius * RASTER_SCALE);
        if (mapping) {
          ctx.drawImage(
            img, mapping.sx, mapping.sy, mapping.sw, mapping.sh,
            mapping.dx * RASTER_SCALE, mapping.dy * RASTER_SCALE,
            mapping.dw * RASTER_SCALE, mapping.dh * RASTER_SCALE,
          );
        } else {
          ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
        }
        // A remote picture taints the canvas and this throws — the honest
        // outcome is "this one is missing", not a blank rectangle.
        resolve(canvas.toDataURL("image/png"));
      } catch (e) {
        resolve(null);
      }
    });
  }

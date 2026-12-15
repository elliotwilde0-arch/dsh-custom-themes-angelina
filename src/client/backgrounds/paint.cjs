/**
 * backgrounds/paint.cjs — painting the chosen pictures onto the zones, and keeping them painted.
 */

module.exports = function (deps) {
  const { ctx } = deps

  const { readSavedBackgrounds } = require('./store.cjs')
  const { ZONES, ZONE_CHROME } = require('./zones.cjs')
  const { parseColor, withAlpha } = require('../shared/color.cjs')
  const { BACKGROUND_URL } = require('../shared/endpoints.cjs')

    /** Inline properties this plugin set on shell elements, for exact removal. */
    let zoneProperties = []

    /**
     * The colour each painted surface's panel fill is based on, for the current pass.
     *
     * Two zones can resolve to the same surface — the composer seat and the tool
     * column both sit inside the conversation column — and the second paint would
     * otherwise read the translucent fill the first one wrote as its basis and
     * compound the transparency. Reset per pass, alongside the removed overrides.
     */
    let zoneBases = new Map()

    /** Attributes this plugin set on shell elements, for exact removal. */
    let zoneAttributes = []

    /** Timer for the bounded retry that waits for the shell's zones to mount. */
    let zoneTimer = null

    /**
     * The surfaces the last pass painted.
     *
     * Kept because a later DOM change has to be judged against what was actually painted:
     * the global entry supplies a picture to zones that have none of their own, so the set
     * of painted zones is not the set of configured ones.
     */
    let paintedSurfaces = []

    /** The fill opacity written on each painted surface this pass, keyed by its element. */
    let paintedFills = new Map()

    /** The zone that painted each surface this pass, keyed by its element. */
    let paintedOwners = new Map()

    /** The picture each painted surface shows this pass, keyed by its element. */
    let paintedPictures = new Map()

    /**
     * The zone element each painted surface was resolved from, keyed by the surface.
     *
     * The observer cannot judge a mutation by the surface alone. A zone's own element is
     * often painted before the surface that belongs on it exists, and the shell can then
     * mount that surface without taking anything away: the picture stays on the zone's
     * element, behind the element that arrived, and only the zone says which is which.
     */
    let paintedAnchors = new Map()

    /** Watches for the shell replacing a painted surface; see {@link watchPaintedZones}. */
    let zoneObserver = null

    /**
     * The picture-layer stylesheet.
     *
     * A `::before` layer cannot be styled inline, so its static rule lives here. Each
     * painted surface carries its picture settings in inline custom properties, so
     * swapping one surface touches only that element: the sheet is not reassigned, and
     * the other zones' rasterised layers are not invalidated. Chrome rules are
     * published separately for the zones that currently have a picture.
     */
    /** Removal of that sheet, handed to the composition root's teardown. */
    let cleanupLayerStyle = () => {}
    const layerStyle = document.createElement('style')
    layerStyle.dataset.plugin = 'dsh-custom-theme'
    layerStyle.dataset.role = 'background-layer'
    cleanupLayerStyle = () => { layerStyle.remove() }
    document.head.append(layerStyle)

    /**
     * The static half of the layer sheet.
     *
     * The declaration block is what makes the picture its own layer rather than the
     * surface's `background-image`: only a separate box can carry the picture's own
     * alpha and a blur without fading or smearing the shell's text, which shares the
     * surface element. `z-index: -1` puts it under the shell's content, and
     * `inset: 0` sizes it to the surface, so the stack is panel fill → picture →
     * content. The values come from custom properties written by the paint pass.
     *
     * A spread picture is anchored to the viewport instead of to its own box, and that is
     * what makes the whole-window entry look like one picture. The shell's columns are
     * opaque, so the frame alone cannot be painted behind them and the picture has to go
     * on every zone; sized against each zone it would be cropped once per zone — a band per
     * column and per bar, each showing its own slice, which reads as a stack of pieces
     * rather than a background. `fixed` moves the positioning area to the viewport, so
     * every zone shows its own window onto the same picture and the seams disappear. A zone
     * with a picture of its own keeps the default: there the picture belongs to that zone,
     * and covering the zone is exactly what was asked for.
     */
    const LAYER_BASE_RULE = `[data-dct-layer]::before {
  content: "";
  position: absolute;
  inset: 0;
  z-index: -1;
  pointer-events: none;
  background-image: var(--dct-bg-image);
  background-repeat: no-repeat;
  background-size: var(--dct-bg-size);
  background-position: var(--dct-bg-position);
  background-attachment: scroll;
  filter: var(--dct-bg-filter, none);
  opacity: var(--dct-bg-opacity);
}`

    const LAYER_FIXED_RULE = `[data-dct-layer][data-dct-attachment="fixed"]::before { background-attachment: fixed; }`

    /**
     * Plugin pages (the plugin manager and the market, embedded or standalone) read as a
     * solid work surface, not a wallpapered conversation. The conversation zone's anchor is
     * the centre column, and on a plugin page that column hosts the page bar or the market
     * root; a conversation hosts neither. This rule is self-conditioning: it is always in the
     * sheet but only matches a painted centre column that contains one of those markers, so
     * it forces that surface opaque and drops its picture layer on plugin pages while leaving
     * every conversation's wallpaper untouched. Both the column itself and a deeper painted
     * descendant are covered, since either can be the surface that covers the anchor.
     */
    const PLUGIN_PAGE_SOLID_RULE = `[class*="_centerCol"][data-dct-layer]:has([class*="_pageBar"]),
[class*="_centerCol"] [data-dct-layer]:has([class*="_pageBar"]),
[class*="_centerCol"][data-dct-layer]:has([data-dsh-market-root]),
[class*="_centerCol"] [data-dct-layer]:has([data-dsh-market-root]) {
  background-color: var(--dsw-alias-bg-base) !important;
}
[class*="_centerCol"][data-dct-layer]:has([class*="_pageBar"])::before,
[class*="_centerCol"] [data-dct-layer]:has([class*="_pageBar"])::before,
[class*="_centerCol"][data-dct-layer]:has([data-dsh-market-root])::before,
[class*="_centerCol"] [data-dct-layer]:has([data-dsh-market-root])::before {
  display: none !important;
}`

    /** Whether the shared base rules are currently published. */
    let publishedBase = false

    /** Zones whose chrome rules are currently in the sheet. */
    let publishedChromeZones = new Set()

    /** Zones that want a picture but had no anchor in the last pass. */
    let lostZones = new Set()

    /** Settings last applied, so the observer can tell a shell change from a settings change. */
    let lastSettingsKey = null

    /** Drop every layer rule; called at the start of each full pass. */
    function clearLayerRules() {
      if (layerStyle.textContent !== '') layerStyle.textContent = ''
      publishedBase = false
      publishedChromeZones = new Set()
    }

    /**
     * Paint a flat zone's picture into the element's own background.
     *
     * A flat zone's element is one the shell renders its own popovers in — the conversation
     * header, whose job list escapes to the root stacking context to clear the transcript —
     * so it must not become a stacking context. The `::before` layer a normal zone gets
     * needs one; an element's own background does not, because a background is painted
     * under its content by definition. The picture therefore goes there, over the panel
     * fill and under the header's buttons, labels and popovers.
     *
     * The layer's two settings are spelled out differently. A background layer has no alpha
     * of its own, so the picture's strength becomes a wash of the fill's own colour laid
     * over it: the fill keeps `panelOpacity` of the basis, and washing the picture with the
     * rest of the basis leaves `opacity` of the picture showing over that colour. A blur
     * has no such form — a background layer carries no filter — so it is left to the zone's
     * other surfaces, and a picture chosen for this zone alone paints sharp.
     * @param surface - The painted element.
     * @param config - `name`, `opacity`, `size` and `position` for the zone.
     * @param color - The fill's basis, already parsed.
     * @param spread - True when the picture is the whole-window one, spread over this zone.
     */
    function paintFlatPicture(surface, config, color, spread) {
      const strength = Math.round(config.opacity * 1000) / 1000
      const wash = withAlpha(color, 1 - strength)
      setZoneProperty(surface, 'background-image', `linear-gradient(${wash}, ${wash}), url("${BACKGROUND_URL(config.name)}")`)
      setZoneProperty(surface, 'background-repeat', 'no-repeat, no-repeat')
      // The wash covers the element; the picture is sized and placed as the user asked.
      setZoneProperty(surface, 'background-size', `100% 100%, ${config.size}`)
      setZoneProperty(surface, 'background-position', `0 0, ${config.position}`)
      // Only a spread picture is anchored to the viewport; a zone's own picture is its own.
      // The spread never reaches a flat zone today — the pass leaves it to the surface behind —
      // so this stays as what the layer would have done had it been the one carrying it.
      if (spread) setZoneProperty(surface, 'background-attachment', 'fixed, fixed')
    }

    /**
     * Take the shell's own rules and fades out of the way of a painted zone.
     *
     * The rules go into the shared layer sheet for as long as the zone has a picture, so a
     * zone that loses its picture — or the next full pass — puts the shell's chrome back with
     * nothing left to undo.
     * @param zone - The zone being painted, from {@link ZONES}.
     * @param rules - The rule list being assembled for the sheet.
     */
    function addZoneChrome(zone, rules) {
      const chrome = ZONE_CHROME[zone.id]
      if (chrome === undefined) return
      for (const entry of chrome) {
        const scope = entry.selector === '' ? zone.selector : `${zone.selector} ${entry.selector}`
        const declarations = entry.declarations
          .split(';')
          .map((declaration) => declaration.trim())
          .filter((declaration) => declaration !== '')
          .map((declaration) => declaration.replace(/\s*!important\s*$/i, '') + ' !important')
          .join('; ')
        rules.push(`${scope} { ${declarations}; }`)
      }
    }

    /**
     * Publish the layer sheet if anything about it changed.
     *
     * Both sets only grow during incremental repaints. Chrome is not withdrawn merely
     * because a zone's anchor is transiently missing — rewriting the sheet would throw away
     * every other zone's rasterised layer, which is the whole-window blink this pass exists
     * to avoid. Full passes reset both through {@link clearLayerRules}.
     */
    function flushLayerRules() {
      for (const surface of paintedSurfaces) {
        if (surface.hasAttribute('data-dct-layer')) publishedBase = true
        const owner = paintedOwners.get(surface)
        if (owner !== undefined) publishedChromeZones.add(owner)
      }
      const rules = []
      if (publishedBase) rules.push(LAYER_BASE_RULE, LAYER_FIXED_RULE, PLUGIN_PAGE_SOLID_RULE)
      for (const zone of ZONES) {
        if (publishedChromeZones.has(zone.id)) addZoneChrome(zone, rules)
      }
      const sheet = rules.join('\n')
      if (layerStyle.textContent !== sheet) layerStyle.textContent = sheet
    }

    /** Remove every inline property and attribute the previous application set. */
    function clearZoneProperties() {
      for (const { element, property } of zoneProperties) element.style.removeProperty(property)
      zoneProperties = []
      zoneBases = new Map()
      for (const { element, name } of zoneAttributes) element.removeAttribute(name)
      zoneAttributes = []
      paintedSurfaces = []
      paintedFills = new Map()
      paintedOwners = new Map()
      paintedPictures = new Map()
      paintedAnchors = new Map()
      lastSettingsKey = null
      lostZones = new Set()
      clearLayerRules()
      if (zoneTimer !== null) {
        window.clearTimeout(zoneTimer)
        zoneTimer = null
      }
    }

    /**
     * Remove everything one painted surface carries, without disturbing the others.
     *
     * The incremental pass replaces a rebuilt panel while the sidebar, dock and other
     * untouched zones keep both their markers and their rasterised layers. Only the
     * properties and attributes this plugin wrote are removed, so the shell's own inline
     * styles are left alone.
     * @param surface - The painted surface to take off the picture.
     */
    function unpaintSurface(surface) {
      zoneProperties = zoneProperties.filter(({ element, property }) => {
        if (element !== surface) return true
        element.style.removeProperty(property)
        return false
      })
      zoneAttributes = zoneAttributes.filter(({ element, name }) => {
        if (element !== surface) return true
        element.removeAttribute(name)
        return false
      })
      paintedSurfaces = paintedSurfaces.filter((element) => element !== surface)
      paintedFills.delete(surface)
      paintedOwners.delete(surface)
      paintedPictures.delete(surface)
      paintedAnchors.delete(surface)
      zoneBases.delete(surface)
    }

    /** Set one inline property and remember it for {@link clearZoneProperties}. */
    function setZoneProperty(element, property, value) {
      element.style.setProperty(property, value, 'important')
      zoneProperties.push({ element, property })
    }

    /**
     * Find the element that actually paints a zone's visible surface.
     *
     * A zone is an outer layout box, and the shell paints the surface the user
     * sees from a descendant component root that covers that box completely. The
     * deepest such opaque descendant is the one to paint on; painting the outer
     * box would be hidden behind it.
     * @param anchor - The zone's outer element.
     * @returns The deepest opaque descendant covering `anchor`, else `anchor`.
     */
    function surfaceOf(anchor) {
      const anchorRect = anchor.getBoundingClientRect()
      const covers = (rect) => rect.width >= anchorRect.width - 1 && rect.height >= anchorRect.height - 1
        && rect.left <= anchorRect.left + 1 && rect.top <= anchorRect.top + 1
        && rect.right >= anchorRect.right - 1 && rect.bottom >= anchorRect.bottom - 1
      let best = { element: anchor, depth: -1 }
      let budget = 20000
      const walk = (element, depth) => {
        for (const child of element.children) {
          if (budget-- <= 0) return
          // The shell wraps its painted roots in zero-size or transparent boxes,
          // so the search descends through elements that do not cover the zone
          // themselves. Only a covering, opaque element can become the surface.
          if (covers(child.getBoundingClientRect())) {
            const color = parseColor(getComputedStyle(child).backgroundColor)
            if (color !== null && color.a > 0 && depth > best.depth) best = { element: child, depth }
          }
          walk(child, depth + 1)
        }
      }
      walk(anchor, 0)
      return best.element
    }

    /**
     * The colour a zone's panel fill is built from.
     *
     * Some anchors — the header, the composer seat, the dock column — have a
     * transparent background of their own and take their colour from an ancestor.
     * Building a fill from such a surface would leave the picture at full strength
     * whatever the fill is set to, so the nearest opaque ancestor supplies the
     * colour instead.
     * @param surface - The painted element.
     * @returns A colour string.
     */
    function tintBasis(surface) {
      const known = zoneBases.get(surface)
      if (known !== undefined) return known
      let fallback = null
      for (let node = surface; node !== null; node = node.parentElement) {
        const color = getComputedStyle(node).backgroundColor
        if (color === '' || color === 'transparent' || color === 'rgba(0, 0, 0, 0)') continue
        const parsed = parseColor(color)
        // A translucent colour is skipped rather than used: it is either the shell's
        // own panel fill or this plugin's own override from an earlier paint, and
        // neither is a stable basis for a fill. Only a fully opaque parsed colour
        // (rgb(), color(srgb ...), …) is a basis; keep the first other colour as a
        // fallback rather than guessing that it is opaque.
        if (parsed !== null && parsed.a >= 1) {
          zoneBases.set(surface, color)
          return color
        }
        if (fallback === null) fallback = color
      }
      // The shell's base-surface token is the colour a transparent panel sits on. Prefer
      // it over black when no ancestor could be parsed; an unparseable token still beats
      // a hard-coded black, because paintZone skips the fill when the basis cannot parse.
      const root = document.documentElement
      const rootStyle = root == null ? null : getComputedStyle(root)
      const token = typeof rootStyle?.getPropertyValue === 'function'
        ? rootStyle.getPropertyValue('--dsw-alias-bg-base').trim()
        : ''
      if (token !== '' && parseColor(token) !== null) {
        zoneBases.set(surface, token)
        return token
      }
      const basis = fallback ?? (token !== '' ? token : null)
      zoneBases.set(surface, basis)
      return basis
    }

    /**
     * The panel fill a nested zone needs to reach its configured opacity.
     *
     * Fills composite: an outer fill of `outer` under an inner one of `inner` leaves
     * `1 - (1 - outer)(1 - inner)` of whatever is behind them covered. Solving that for the
     * inner fill is what keeps a zone nested in another — the composer seat inside the
     * conversation column — at the opacity the user configured for it, instead of quietly
     * compounding the two into a near-black block.
     * @param target - The zone's configured fill opacity, 0–1.
     * @param outer - The opacity of the painted fill already covering it, 0–1.
     * @returns The opacity this surface's own fill should be written with.
     */
    function fillAlpha(target, outer) {
      if (outer <= 0) return target
      if (outer >= 1) return 0
      const alpha = 1 - (1 - target) / (1 - outer)
      return alpha < 0 ? 0 : alpha
    }

    /**
     * Paint one zone's picture.
     *
     * The surface element only keeps the two things the layer needs from it: the
     * panel fill, and a stacking context for the layer to sit in. The picture itself
     * goes on a `::before` layer, so the stack reads panel fill → picture → the
     * shell's own content.
     *
     * `isolation: isolate` is what makes that order hold. Without it the layer's
     * `z-index: -1` escapes to the nearest ancestor stacking context and can be
     * hidden behind a background that is painted there; with it, the layer is
     * confined to this surface, above its own background and below its content, and
     * no `z-index` is put on the surface itself, so the shell's own layering is left
     * alone. A `static` surface also needs `position: relative` for the layer to be
     * constrained by it.
     *
     * A `flat` zone — one whose element the shell renders its own popovers in — cannot
     * afford that context at all, so its picture is painted into the element's own
     * background instead; see {@link paintFlatPicture}.
     * @param anchor - The zone's outer element.
     * @param config - `name`, `opacity`, `panelOpacity`, `size`, `position` and
     * `blur` for the zone.
     * @param spread - True when the picture is the whole-window one, spread over this zone.
     */
    function paintZone(zone, anchor, config, spread) {
      const surface = surfaceOf(anchor)
      const basis = tintBasis(surface)
      const color = basis === null ? null : parseColor(basis)
      // A zone nested inside another painted zone — the composer seat sits inside the
      // conversation column — must not stack a second fill on the outer one: two 91%
      // fills composite to 99%, which reads as an opaque black block over the picture,
      // and it is the picture that a nested zone is changing the look of. So this zone
      // brings the fill the user configured for it, and nothing more.
      //
      // The `global` entry is the whole-window picture, painted on the frame and spread
      // over every zone precisely because the shell's columns are opaque: a layer on the
      // frame is behind those columns and invisible in all of them. It therefore never
      // counts as a fill already under a zone, or the spread would cancel itself out.
      const enclosing = paintedSurfaces.filter((element) => element !== surface
        && typeof element.contains === 'function' && element.contains(anchor)
        && paintedOwners.get(element) !== 'global')
      // The panel fill sits under the picture, so its own alpha is what decides how
      // much of the app backdrop shows through. Only an incomplete fill is written:
      // leaving the shell's own colour alone at 100% keeps whatever alpha it had.
      if (config.panelOpacity < 100 && color !== null) {
        const target = config.panelOpacity / 100
        const outer = enclosing.length === 0
          ? 0
          : Math.max(...enclosing.map((element) => paintedFills.get(element) ?? 0))
        const alpha = fillAlpha(target, outer)
        setZoneProperty(surface, 'background-color', withAlpha(color, alpha))
        paintedFills.set(surface, alpha)
      }
      // The layer escapes to the nearest ancestor stacking context unless this
      // surface becomes one, which would let an ancestor's background cover the
      // picture. `isolation` creates that context without adding a `z-index`, so the
      // shell's own layering is left exactly as it was.
      //
      // A flat zone is the exception, and needs no exception in the shell: its element is
      // one the shell renders popovers in, and a popover that escapes to the root stacking
      // context is trapped — and then painted over by the conversation — the moment this
      // element becomes a context of its own. Its picture goes on the background instead.
      if (zone.flat !== true) {
        setZoneProperty(surface, 'isolation', 'isolate')
        // An absolutely positioned layer is laid out against its nearest positioned
        // ancestor, so a static surface would let the picture escape the element it is
        // meant to fill. This only ever runs on a static surface: one that is already
        // positioned keeps the containing block its own descendants already use.
        //
        // The composer seat is the exception: its position belongs to the shell's phase
        // rules and to the zone chrome that pins it below the transcript. The seat is
        // static in the hero phase, so writing inline `position: relative !important` here
        // would stick and beat the active phase's absolute/sticky geometry, leaving the
        // composer in the transcript flow. Its chrome supplies a containing block when it
        // needs one and `position: absolute` in the active phase.
        if (!surface.hasAttribute('data-composer-seat') && getComputedStyle(surface).position === 'static') {
          setZoneProperty(surface, 'position', 'relative')
        }
      }
      // The colour the fill was built from, recorded so tooling and tests can read the
      // basis. `basis` was captured before the fill above overrode the element's own
      // computed colour, so what is recorded is the surface's real colour.
      if (basis !== null) {
        surface.setAttribute('data-dct-tint', basis)
        zoneAttributes.push({ element: surface, name: 'data-dct-tint' })
      }
      surface.setAttribute('data-dct-zone', config.zone)
      zoneAttributes.push({ element: surface, name: 'data-dct-zone' })
      // A nested zone only skips its own layer when the picture behind it is the very same
      // one — same image, same sizing, same strength, same anchoring — because then a
      // second copy would only read stronger than the user asked for. A nested zone with a
      // picture of its own keeps it: dropping it is how the whole-window entry once wiped
      // every zone's layer at once, since they are all nested in the frame.
      const picture = `${config.name}|${config.size}|${config.position}|${config.opacity}|${config.blur}|${spread ? 'fixed' : 'boxed'}`
      const covered = enclosing.some((element) => paintedPictures.get(element) === picture)
      if (!covered) {
        if (zone.flat === true) {
          paintFlatPicture(surface, config, color, spread)
        } else {
          surface.setAttribute('data-dct-layer', '')
          zoneAttributes.push({ element: surface, name: 'data-dct-layer' })
          // The `::before` rule is static; only this surface's custom properties change, so
          // replacing a panel never invalidates the stylesheet or the other zones' layers.
          setZoneProperty(surface, '--dct-bg-image', `url("${BACKGROUND_URL(config.name)}")`)
          setZoneProperty(surface, '--dct-bg-size', config.size)
          setZoneProperty(surface, '--dct-bg-position', config.position)
          setZoneProperty(surface, '--dct-bg-opacity', String(Math.round(config.opacity * 1000) / 1000))
          if (config.blur > 0) setZoneProperty(surface, '--dct-bg-filter', `blur(${config.blur}px)`)
          if (spread) {
            surface.setAttribute('data-dct-attachment', 'fixed')
            zoneAttributes.push({ element: surface, name: 'data-dct-attachment' })
          }
        }
      }
      paintedPictures.set(surface, picture)
      paintedOwners.set(surface, zone.id)
      paintedAnchors.set(surface, anchor)
      paintedSurfaces.push(surface)
    }

    /**
     * Whether a set of boxes together covers `anchor`.
     *
     * Sampled on a grid rather than compared edge by edge, because the shell's
     * boxes overlap arbitrarily.
     * @param anchor - The element to cover.
     * @param others - Candidate covering elements; `undefined` entries are skipped.
     * @returns True when every sampled point lies inside some box.
     */
    function fullyCovered(anchor, others) {
      const rect = anchor.getBoundingClientRect()
      const boxes = others.filter((element) => element !== undefined).map((element) => element.getBoundingClientRect())
      const steps = 8
      for (let column = 0; column <= steps; column++) {
        for (let row = 0; row <= steps; row++) {
          const x = rect.left + (rect.width * column) / steps
          const y = rect.top + (rect.height * row) / steps
          if (!boxes.some((box) => x >= box.left && x <= box.right && y >= box.top && y <= box.bottom)) return false
        }
      }
      return true
    }

    /**
     * Whether a zone wants a picture in this settings object.
     *
     * A zone with its own picture always wants one; a non-flat zone with no picture of its
     * own takes the whole-window picture, while a flat zone relies on the surface behind it
     * instead of painting the spread itself.
     */
    function zoneWantsPicture(zone, settings) {
      if (settings[zone.id].name !== '') return true
      return zone.id !== 'global' && zone.flat !== true && settings.global.name !== ''
    }

    /** Whether any zone in these settings asks for a picture. */
    function settingsHavePictures(settings) {
      return ZONES.some((zone) => settings[zone.id].name !== '')
    }

    /**
     * Plan the zone paints in order.
     *
     * `global` paints the other zones as well, because the shell's columns cover the frame
     * completely and only their own surfaces are visible. A zone with its own image is
     * painted after the global one, so it wins.
     * @param settings - Per-zone settings from {@link readSavedBackgrounds}.
     * @param targets - The zone anchors found in the document.
     * @returns Paint plans, in the order they have to be applied.
     */
    function plannedPaints(settings, targets) {
      const plans = []
      const ordered = ZONES.filter((zone) => zone.id !== 'global')
      if (settings.global.name !== '') {
        const others = ordered.map((zone) => targets.get(zone.id))
        for (const zone of ZONES) {
          const anchor = targets.get(zone.id)
          if (anchor === undefined) continue
          // A zone with an image of its own is painted below, over the global one.
          if (zone.id !== 'global' && settings[zone.id].name !== '') continue
          // A flat zone takes the spread from the surface behind it. Its element is the
          // transparent header of the column below, so that column's own layer already shows
          // this picture at the strength and blur the user asked for, and the flat picture
          // could only add a second, sharp copy — the blur being exactly what a background
          // layer cannot carry.
          if (zone.flat === true) continue
          // The column fills are translucent, so painting a fully covered frame as
          // well would show the same picture twice and read stronger than configured.
          if (zone.id === 'global' && fullyCovered(anchor, others)) continue
          // The global entry supplies the picture, its alpha and its blur; how opaque
          // the panel fill stays is a property of the zone itself, so it is taken from
          // that zone's own entry even when the picture comes from the global one.
          plans.push({
            zone,
            anchor,
            config: { ...settings.global, panelOpacity: settings[zone.id].panelOpacity, zone: zone.id },
            spread: true,
          })
        }
      }
      for (const zone of ordered) {
        const anchor = targets.get(zone.id)
        if (anchor === undefined || settings[zone.id].name === '') continue
        plans.push({ zone, anchor, config: { ...settings[zone.id], zone: zone.id }, spread: false })
      }
      return plans
    }

    /**
     * Paint every configured zone.
     *
     * This is the full pass: it clears everything the previous application wrote and rebuilds
     * the sheet, which is what a settings or theme change needs so the palette and fills are
     * rebuilt from scratch. The observer uses {@link reconcileBackgrounds} instead, so a shell
     * rebuild does not strip the zones that were never replaced.
     * @param settings - Per-zone settings from {@link readSavedBackgrounds}.
     * @returns Whether the shell's zone elements were found.
     */
    function applyBackgrounds(settings) {
      clearZoneProperties()
      lastSettingsKey = JSON.stringify(settings)
      const targets = new Map()
      for (const zone of ZONES) {
        const element = document.querySelector(zone.selector)
        if (element !== null) targets.set(zone.id, element)
      }
      for (const plan of plannedPaints(settings, targets)) {
        paintZone(plan.zone, plan.anchor, plan.config, plan.spread)
      }
      // Only a zone the user actually configured can be reported missing; a warn
      // on every repaint would fire for everyone who never sets a background.
      for (const zone of ZONES) {
        if (settings[zone.id].name !== '' && !targets.has(zone.id)) {
          ctx.logger.warn('dsh-custom-theme: zone %s has an image but matched no element (%s)', zone.id, zone.selector)
        }
      }
      lostZones = new Set(ZONES
        .filter((zone) => zoneWantsPicture(zone, settings) && !targets.has(zone.id))
        .map((zone) => zone.id))
      flushLayerRules()
      if (settingsHavePictures(settings)) watchPaintedZones()
      else unwatchPaintedZones()
      return targets.size > 0
    }

    /**
     * Repaint only the zones the shell replaced, keeping every untouched zone on its layer.
     *
     * A full pass clears every zone's properties and rewrites the layer sheet, which makes the
     * whole window blink while the pictures are rasterised again. A shell rebuild — sending a
     * message, switching sessions — usually replaces one zone's surface and leaves the rest
     * alone. Keeping matching surfaces means only the replaced one is unpainted and painted,
     * and because the layer sheet is not rewritten the other zones are not invalidated.
     *
     * If the settings changed between passes this falls back to a full pass, so the observer
     * still picks up a background or theme change made while it was running.
     * @param settings - Per-zone settings from {@link readSavedBackgrounds}.
     * @returns Whether the shell's zone elements were found.
     */
    function reconcileBackgrounds(settings) {
      if (lastSettingsKey !== JSON.stringify(settings)) return applyBackgrounds(settings)
      const targets = new Map()
      for (const zone of ZONES) {
        const element = document.querySelector(zone.selector)
        if (element !== null) targets.set(zone.id, element)
      }
      if (targets.size === 0) return applyBackgrounds(settings)
      const plans = plannedPaints(settings, targets)
      const wantedZones = new Set(plans.map((plan) => plan.zone.id))
      const existingByOwner = new Map()
      for (const surface of paintedSurfaces) {
        const owner = paintedOwners.get(surface)
        if (owner === undefined) continue
        if (!existingByOwner.has(owner)) existingByOwner.set(owner, [])
        existingByOwner.get(owner).push(surface)
      }
      const keepSurfaces = new Set()
      const pendingPlans = []
      for (const plan of plans) {
        const existing = existingByOwner.get(plan.zone.id) ?? []
        const reusable = existing.length === 1
          && existing[0].isConnected
          && paintedAnchors.get(existing[0]) === plan.anchor
          && paintedOwners.get(existing[0]) === plan.zone.id
        // A connected surface can still stop being the visible one when the shell mounts an
        // opaque panel over it; only a fresh surface resolution proves it is still the right
        // element, and that is the one case the identity check has to read layout for.
        if (reusable && surfaceOf(plan.anchor) === existing[0]) {
          keepSurfaces.add(existing[0])
          continue
        }
        pendingPlans.push(plan)
      }
      const pendingZones = new Set(pendingPlans.map((plan) => plan.zone.id))
      const staleSurfaces = []
      for (const surface of paintedSurfaces) {
        if (keepSurfaces.has(surface)) continue
        const owner = paintedOwners.get(surface)
        if (owner === undefined || pendingZones.has(owner) || !wantedZones.has(owner)) {
          staleSurfaces.push(surface)
        }
      }
      for (const surface of staleSurfaces) unpaintSurface(surface)
      for (const plan of pendingPlans) paintZone(plan.zone, plan.anchor, plan.config, plan.spread)
      lostZones = new Set(ZONES
        .filter((zone) => zoneWantsPicture(zone, settings) && !targets.has(zone.id))
        .map((zone) => zone.id))
      flushLayerRules()
      if (settingsHavePictures(settings)) watchPaintedZones()
      else unwatchPaintedZones()
      return targets.size > 0
    }

    /**
     * Apply the backgrounds once the shell has rendered its zones.
     *
     * At boot the plugin can run before the shell mounts, so a bounded retry waits
     * for the zone elements instead of dropping the settings silently.
     * @param settings - Per-zone settings.
     * @param attempt - Retry counter; the wait gives up after roughly five seconds.
     * @param incremental - True when the repaint was triggered by a shell rebuild and untouched
     * zones should keep their layers; settings and theme changes always take the full pass.
     */
    function applyBackgroundsWhenReady(settings, attempt = 0, incremental = false) {
      const applied = incremental ? reconcileBackgrounds(settings) : applyBackgrounds(settings)
      if (applied) return
      if (attempt >= 20) return
      zoneTimer = window.setTimeout(() => {
        zoneTimer = null
        applyBackgroundsWhenReady(settings, attempt + 1, incremental)
      }, 250)
    }

    /**
     * Watch for the shell replacing an element a picture was painted on.
     *
     * The shell rebuilds whole subtrees as the user moves around: opening a conversation
     * swaps the column, its header and the composer seat for new elements, and the markers
     * and inline properties the pass wrote go away with the old ones. Only the sidebar,
     * which is not rebuilt, keeps its picture — the conversation half goes bare until
     * something asks for a repaint.
     *
     * That repaint happens here, synchronously, and never on a timer: a MutationObserver
     * callback runs before the browser paints, so the replacement elements are painted in
     * the same frame the shell put them in and no bare column is ever shown. A debounce
     * used to sit here — 150 ms, to keep a running turn from repainting the app on every
     * mutation — and that delay was itself the flash: the new column existed, visibly
     * unpainted, until the timer fired. The check is now one identity test per painted
     * surface, which is cheap enough to run on every mutation.
     *
     * The repaint is incremental: a rebuilt conversation panel is replaced, while the
     * sidebar, dock and frame keep their layers and the shared sheet is not rewritten. A full
     * pass here would strip every zone and re-rasterise every picture, which is what made the
     * whole window blink on send and on session switch.
     *
     * Only the child list is watched. The pass writes attributes and a stylesheet, never
     * nodes, so its own work cannot reach this and there is no repaint loop to guard
     * against; an attribute change could not detach a surface anyway.
     */
    function watchPaintedZones() {
      if (zoneObserver !== null || typeof window.MutationObserver === 'undefined') return
      zoneObserver = new window.MutationObserver((records) => {
        // Nothing to do unless the shell actually took a painted element away, put one
        // where a painted picture now sits behind it, or restored a zone whose anchor was
        // missing from the last pass: a running turn adds nodes to the transcript steadily,
        // and those tests are what keep that free.
        if (!paintedSurfaces.some((element) => !element.isConnected)
          && !mountedOverAPicture(records)
          && !addedNodeRestoresLostZone(records)) return
        // Read fresh rather than reused from the pass that painted last: a repaint is
        // triggered by the shell rebuilding, not by a settings change, so it belongs to no
        // one pass, and the store is where the current settings live between them.
        applyBackgroundsWhenReady(readSavedBackgrounds(), 0, true)
      })
      zoneObserver.observe(document.body, { childList: true, subtree: true })
    }

    /** Stop watching, because no picture is painted or the plugin is being torn down. */
    function unwatchPaintedZones() {
      if (zoneObserver !== null) {
        zoneObserver.disconnect()
        zoneObserver = null
      }
    }

    /**
     * Whether a zone's anchor was missing from the last pass and a new node restores it.
     *
     * The conversation column can be replaced as a whole: the old anchor — and the surface
     * painted inside it — is removed, and a new anchor arrives in a later commit. At the pass
     * in between there is no column to paint, so the zone is recorded in {@link lostZones} and
     * the observer is kept alive even though nothing is painted. This is what turns that new
     * anchor back into a painted zone without waiting for the next settings change.
     * @param records - The mutation records the observer was handed.
     * @returns True when one of the missing zones' anchors arrived.
     */
    function addedNodeRestoresLostZone(records) {
      if (lostZones.size === 0) return false
      const selectors = ZONES.filter((zone) => lostZones.has(zone.id)).map((zone) => zone.selector)
      for (const record of records) {
        if (record === null || record === undefined) continue
        for (const node of record.addedNodes ?? []) {
          if (node === null || node === undefined || node.nodeType !== 1) continue
          for (const selector of selectors) {
            if (typeof node.matches === 'function' && node.matches(selector)) return true
            if (typeof node.querySelector === 'function' && node.querySelector(selector) !== null) return true
          }
        }
      }
      return false
    }

    /**
     * Whether a newly added subtree can become a zone anchor's visible surface.
     *
     * The shell mounts a zone's surface on its own schedule, and a pass can land in the gap:
     * the conversation column is rendered a commit before the panel that fills it, so a pass
     * in between resolves the zone to the column itself and paints the picture there. When the
     * panel arrives it covers the picture. The identity test in {@link watchPaintedZones}
     * cannot see that — nothing the pass painted left the document — so this looks for the one
     * shape that changes where the picture should be: an opaque box covering the anchor.
     *
     * Only the added subtree is measured, and only after a zone was painted at its anchor.
     * Ordinary additions inside such a zone — a send button turning into a stop button, a span
     * streaming into the composer — are tiny or transparent and return false without touching
     * the rest of the zone.
     * @param anchor - The zone's outer element.
     * @param root - The added element to examine.
     * @returns True when an opaque covering element exists in the added subtree.
     */
    function hasOpaqueSurfaceUnder(anchor, root) {
      const anchorRect = anchor.getBoundingClientRect()
      const covers = (rect) => rect.width >= anchorRect.width - 1 && rect.height >= anchorRect.height - 1
        && rect.left <= anchorRect.left + 1 && rect.top <= anchorRect.top + 1
        && rect.right >= anchorRect.right - 1 && rect.bottom >= anchorRect.bottom - 1
      let budget = 20000
      const visit = (element) => {
        if (budget-- <= 0) return false
        if (covers(element.getBoundingClientRect())) {
          const color = parseColor(getComputedStyle(element).backgroundColor)
          if (color !== null && color.a > 0) return true
        }
        for (const child of element.children) {
          if (visit(child)) return true
        }
        return false
      }
      return visit(root)
    }

    /**
     * Whether this mutation put an element where a painted picture now sits behind it.
     *
     * The shell mounts a zone's surface on its own schedule, and a pass can land in the gap.
     * The conversation column is the one that matters: the column is rendered a commit before
     * the panel that fills it, so a pass in between resolves the zone to the column itself and
     * paints the picture there. When the panel arrives it covers the picture, and it stays
     * covered — nothing the pass painted left the document, so the identity test in
     * {@link watchPaintedZones} cannot see it, and without this the zone is never looked at
     * again. That is the session switch that lost its background.
     *
     * An element the shell adds inside a zone, but outside the surface that zone's picture is
     * on, is exactly that shape: the element is new, it is in the zone, and the picture is not
     * on it. Nodes that arrive inside the painted surface are the shell's own content — a reply
     * streaming into a painted conversation is the common one — and they cannot change where
     * the picture is, so they stay off the repaint path.
     *
     * A zone painted at its anchor — the composer seat, whose InputBar card does not cover the
     * seat — is different again. There the ordinary contents of the zone arrive above the
     * picture, but only a new opaque covering box changes where the picture belongs. Treating
     * every arrival as such a change made every send and every button swap repaint the whole
     * window; {@link hasOpaqueSurfaceUnder} keeps those out while still catching a panel
     * mounted over an anchor-painted column.
     *
     * The whole-window entry is exempt: its anchor is the app frame, which holds every later
     * node in the window, so testing it would repaint the app on every reply.
     * @param records - The mutation records the observer was handed.
     * @returns True when a repaint is owed.
     */
    function mountedOverAPicture(records) {
      for (const record of records) {
        if (record === null || record === undefined) continue
        for (const node of record.addedNodes ?? []) {
          if (node === null || node === undefined || node.nodeType !== 1) continue
          for (const surface of paintedSurfaces) {
            if (paintedOwners.get(surface) === 'global') continue
            const anchor = paintedAnchors.get(surface)
            if (anchor === undefined || !anchor.contains(node)) continue
            // The picture is on a deeper surface, so the shell's own content inside it is not
            // behind the picture and owes nothing. Content that arrives in the zone but
            // outside that surface, though, can cover it.
            if (surface !== anchor) {
              if (surface.contains(node)) continue
              return true
            }
            if (hasOpaqueSurfaceUnder(anchor, node)) return true
          }
        }
      }
      return false
    }

  return { applyBackgrounds, applyBackgroundsWhenReady, watchPaintedZones, unwatchPaintedZones, clearZoneProperties, setZoneProperty, mountedOverAPicture, disposeLayerStyle: () => cleanupLayerStyle() }
}

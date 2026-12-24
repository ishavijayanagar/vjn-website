# Preferences

- Keep responses short and concise.
- Don't hallucinate — verify before stating facts.
- Always check the localhost website currently open in VS Code before reporting on changes.

# Isha-inspired UI style guide (use for all new UI; supersedes earlier palette notes)

Colours
- Primary (CTAs, active accents): Vermilion #CF4520 (chosen by the owner, replaces saffron #EC671B); hover #B13A19; light tint #FBECE7 (badges, date chips)
- Surfaces: white #FFFFFF (cards, reading), sand #E4DED4 (secondary sections), cream #F6F3EE (alternating bands)
- Ink: primary #28231E (headings), secondary #5A534C (body/excerpts), muted #847B72 (dates, metadata)
- Border/divider: #D8D0C5 (hairline). Dark utility bar/hero overlay: #28231E

Fonts
- Display/headings: Cormorant Garamond (700), fallback Georgia, serif
- UI/body/buttons: Plus Jakarta Sans, fallback system sans-serif
- Load from Google Fonts (css2 URL). Uppercase eyebrow tags: 12px, 700, letter-spacing 0.1em, primary colour

Type scale: hero clamp(2.25rem,4.5vw,3.5rem) · h2 clamp(1.75rem,3vw,2.375rem) · h3 1.375rem · body-lg 1.125rem · body 1rem · small 0.875rem · xs 0.75rem. Body line-height 1.65.

Shape and elevation
- Radius: 4px (buttons, chips), 8px (cards), 9999px (pill buttons)
- Card shadow 0 4px 20px rgba(40,35,30,.06); hover 0 10px 28px rgba(40,35,30,.12) with translateY(-4px)
- Section padding clamp(3.5rem,6vw,5.5rem); container max 1240px

Buttons
- .btn: 14px, weight 600, letter-spacing .02em, padding .75rem 1.625rem, radius 4px, 1.5px border, 0.2s transitions
- Primary: #CF4520 with white text. Outline: transparent, ink border, fills ink on hover. Pill variant for header CTAs

Patterns: sticky header with dark utility bar; hero with dark gradient overlay (white text); 16:9 media cards with uppercase tag, title, excerpt, meta row; event row = tinted date chip + title/location + Register button.

Not yet applied to the attendance desk, which still uses the earlier brown/cream palette, Fedra headings and Open Sans buttons.

# Cache busting (attendance desk)

Phones cache attendance.js/css and have no hard refresh. After changing attendance.js or attendance.css, always run `node scripts/bump-assets.js` before committing: it updates the `?v=` hashes in attendance.html and sw.js and bumps the service-worker cache name. The desk then reloads itself when the new version arrives.

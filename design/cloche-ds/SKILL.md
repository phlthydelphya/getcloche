---
name: cloche-design
description: Use this skill to design or build anything for Cloche, production or throwaway (pages, mockups, prototypes, app screens). It holds the Lines design system: the dessert palette with an avocado dark theme, Nunito, the line language tied to call events, one-circle marks and plain CSS components.
user-invocable: true
---

Read README.md in this folder first, then SOURCES.md for anything you need to trace.
For visual artifacts, link styles.css (or copy tokens/ and components/components.css) and inline marks from marks/; open guidelines/*.html to see each part in both themes.
For production code, use the roles in tokens/colors.css, never palette names, and check new colour pairs with `node design/cloche-ds/tokens/contrast.cjs`.
Do not design in the retired pochoir style (plates, mustard, forest, hand-drawn squiggles).
If the user invokes this skill with no other guidance, ask what they want to build, then act as an expert designer who outputs HTML artifacts or production code, as the need is.

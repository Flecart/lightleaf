// The look of the paper. Change it here; main.typ only holds the text.
#let paper(title: [], authors: (), abstract: none, column-count: 2, body) = {
  set document(title: title, author: authors.map(a => a.name))
  set page(paper: "a4", margin: (x: 1.8cm, y: 2.2cm), numbering: "1", columns: column-count)
  set columns(gutter: 0.8cm)
  set text(size: 10pt, lang: "en")
  set par(justify: true, leading: 0.55em)
  set heading(numbering: "1.1")
  show heading.where(level: 1): set text(size: 12pt)
  show heading: set block(above: 1.3em, below: 0.7em)
  set math.equation(numbering: "(1)")
  show figure.where(kind: table): set figure.caption(position: top)
  show figure.caption: set text(size: 9pt)

  place(top + center, scope: "parent", float: true, clearance: 2em, {
    text(size: 18pt, weight: "bold", title)
    v(0.8em)
    grid(
      columns: (1fr,) * calc.max(1, calc.min(authors.len(), 3)),
      row-gutter: 1em,
      ..authors.map(a => align(center)[
        *#a.name* \
        #a.affiliation \
        #link("mailto:" + a.email, raw(a.email))
      ]),
    )
    if abstract != none {
      v(0.6em)
      block(width: 86%, align(left)[*Abstract.* #abstract])
    }
  })

  body
}

#import "template.typ": paper

#show: paper.with(
  title: [A Clear and Specific Title],
  authors: (
    (name: "First Author", affiliation: "University of Somewhere", email: "first@example.org"),
    (name: "Second Author", affiliation: "Research Institute", email: "second@example.org"),
  ),
  abstract: [
    State the problem, say why it matters, describe what you did, and give the main result with a number. Four to six
    sentences are usually enough.
  ],
)

= Introduction <introduction>

Open with the question the paper answers. Cite the work you build on, such as the original description of literate
programming @knuth1984literate.

Our contributions are:
- a method for the problem described above (@method);
- an evaluation that shows where it helps and where it does not (@results).

= Method <method>

Given observations $(x_i, y_i)$ for $i = 1, dots, n$, we minimise the regularised squared error

$ hat(theta) = op("arg min", limits: #true)_theta 1/n sum_(i=1)^n (y_i - f_theta (x_i))^2 + lambda norm(theta)_2^2. $ <objective>

Refer to it as @objective. @overview shows the steps.

#figure(
  stack(
    dir: ltr,
    spacing: 6pt,
    ..("Data", $arrow$, "Model", $arrow$, "Result").map(it => if type(it) == str {
      box(stroke: 0.6pt, radius: 3pt, inset: 7pt, fill: luma(245), it)
    } else {
      box(inset: (y: 7pt), it)
    }),
  ),
  caption: [Overview of the approach.],
) <overview>

= Results <results>

Tell the reader what to look at before they look. The numbers in @numbers are placeholders.

#figure(
  table(
    columns: 3,
    align: (left, right, right),
    stroke: none,
    table.hline(),
    [Method], [Dataset A], [Dataset B],
    table.hline(stroke: 0.5pt),
    [Baseline], [0.00], [0.00],
    [Ours], [0.00], [0.00],
    table.hline(),
  ),
  caption: [Error on the test set (placeholder values).],
) <numbers>

= Conclusion

Repeat the answer to the question from @introduction, name the main limitation, and say what follows from the result.

#bibliography("references.bib", title: "References", style: "ieee")

---
title: Writing with figures and tables
date: 2025-02-10
tags: [howto]
---

# Writing with figures and tables

Drag an image into the project and embed it with `![[figure.png]]` or `![A caption](../images/figure.png)`.

| Element | Syntax |
|---|---|
| Link to a page | `[[about]]` |
| Link with a label | `[[about\|who I am]]` |
| Inline math | `$e^{i\pi} + 1 = 0$` |

Code blocks keep their formatting:

```python
def greet(name):
    return f"Hello, {name}!"
```

This post continues [[2025-01-first-post|the first one]], which therefore lists it under *Linked from*.

# slugify

`slugify(text)` turns a string into a URL slug.

Rules:
1. The text is lowercased.
2. Every run of one or more characters other than `a-z` and `0-9` becomes exactly one hyphen.
3. A slug never starts or ends with a hyphen.
4. Text without any `a-z` or `0-9` gives the empty string.

Input that is not a string throws a `TypeError`.

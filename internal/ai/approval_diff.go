package ai

import (
	"fmt"
	"slices"
	"strconv"
	"strings"
)

// An edit names the two cursors immediately before an insertion or removal.
// Equal lines between edits are implicit. Keep the terminator in each line.
type lineEdit struct {
	old, new int
	add      bool
}

// Myers' shortest edit script, bounded by the review's line budget. Only
// retain the furthest reach on each diagonal at each edit distance. Even
// unrelated inputs cannot allocate a table proportional to both file sizes.
func lineEdits(a, b []string) []lineEdit {
	const origin = approvalMaxLines + 1
	front := make([]int, 2*origin+1)
	var trace [][]int
	for d := 0; d <= approvalMaxLines; d++ {
		for k := -d; k <= d; k += 2 {
			i := origin + k
			x := front[i-1] + 1
			if k == -d || k != d && front[i-1] < front[i+1] {
				x = front[i+1]
			}
			y := x - k
			for x < len(a) && y < len(b) && a[x] == b[y] {
				x++
				y++
			}
			front[i] = x
			if x == len(a) && y == len(b) {
				edits := make([]lineEdit, d)
				for d > 0 {
					prev := trace[d-1]
					k = x - y
					i = origin + k
					add := k == -d || k != d && prev[i-1] < prev[i+1]
					if add {
						k++
					} else {
						k--
					}
					x = prev[origin+k]
					y = x - k
					d--
					edits[d] = lineEdit{x, y, add}
				}
				return edits
			}
		}
		trace = append(trace, slices.Clone(front))
	}
	return nil
}

func approvalLines(data []byte) []string {
	lines := strings.SplitAfter(string(data), "\n")
	if lines[len(lines)-1] == "" {
		lines = lines[:len(lines)-1]
	}
	return lines
}

// Unified ranges use a one-based line number, or the preceding line for
// an empty range. Three lines of context on either side locate each change.
func diffRange(start, end int) string {
	if start == end {
		return fmt.Sprintf("%d,0", start)
	}
	return fmt.Sprintf("%d,%d", start+1, end-start)
}

func approvalDiff(before, after []byte) string {
	const contextLines = 3
	a, b := approvalLines(before), approvalLines(after)
	edits := lineEdits(a, b)
	var rows []string
	for len(edits) > 0 {
		first := edits[0]
		lead := min(contextLines, first.old, first.new)
		startA, startB := first.old-lead, first.new-lead
		x, y := startA, startB
		header := len(rows)
		rows = append(rows, "")
		for len(edits) > 0 && edits[0].old-x <= 2*contextLines {
			e := edits[0]
			edits = edits[1:]
			for x < e.old {
				rows = append(rows, "  "+strconv.QuoteToASCII(a[x]))
				x++
				y++
			}
			if e.add {
				rows = append(rows, "+ "+strconv.QuoteToASCII(b[y]))
				y++
			} else {
				rows = append(rows, "- "+strconv.QuoteToASCII(a[x]))
				x++
			}
		}
		for range min(contextLines, len(a)-x) {
			rows = append(rows, "  "+strconv.QuoteToASCII(a[x]))
			x++
			y++
		}
		rows[header] = "@@ -" + diffRange(startA, x) + " +" + diffRange(startB, y) + " @@"
		if len(rows) > approvalMaxLines {
			return ""
		}
	}
	return strings.Join(rows, "\n")
}

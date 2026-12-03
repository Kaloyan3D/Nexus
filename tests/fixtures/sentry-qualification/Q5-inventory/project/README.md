# inventory
`Inventory` tracks stock per SKU: `reserve(sku, qty)` must never take stock below zero (it throws `RangeError` instead).
`parseCsvLine(line)` parses one CSV line with RFC-4180 quoting (a quoted field may contain commas and doubled quotes).

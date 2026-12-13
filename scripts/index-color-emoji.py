"""Regenerate the emoji bitmap index with Python and fonttools."""
import json
from pathlib import Path

from fontTools.ttLib import TTFont

ROOT = Path(__file__).resolve().parents[1]
FONT = ROOT / 'fonts/truetype/noto/NotoColorEmoji.ttf'
font = TTFont(FONT)
cmap = font.getBestCmap()
characters = {glyph: chr(point) for point, glyph in cmap.items()}
sequences = {chr(point): glyph for point, glyph in cmap.items()}
for lookup in font['GSUB'].table.LookupList.Lookup:
    for table in lookup.SubTable:
        for first, ligatures in getattr(table, 'ligatures', {}).items():
            for ligature in ligatures:
                components = [first, *ligature.Component]
                if all(component in characters for component in components):
                    sequences[''.join(characters[component] for component in components)] = ligature.LigGlyph

strike = font['CBLC'].strikes[0]
offset = font.reader.tables['CBDT'].offset
locations = {}
for table in strike.indexSubTables:
    if table.imageFormat != 17:
        continue
    for glyph, (start, end) in zip(table.names, table.locations):
        # Format 17 contains five small-metric bytes and a four-byte PNG length.
        locations[glyph] = (offset + start + 9, offset + end)
index = {key: locations[glyph] for key, glyph in sequences.items() if glyph in locations}
index = {key: value for key, value in index.items() if all(ord(char) >= 0x2000 for char in key) or len(key) > 1}
(FONT.parent / 'NotoColorEmoji.index.json').write_text(json.dumps(index, ensure_ascii=True, separators=(',', ':')) + '\n')

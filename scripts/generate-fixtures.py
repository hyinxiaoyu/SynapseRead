#!/usr/bin/env python3
"""Regenerates the binary fixtures in fixtures/documents. Output is deterministic.

Hand-written so the fixtures stay tiny and their exact contents are known to tests.
"""

import hashlib
import struct
import zipfile
import zlib
from pathlib import Path

OUT = Path(__file__).resolve().parent.parent / "fixtures" / "documents"


def escape(text):
    return text.replace("\\", "\\\\").replace("(", "\\(").replace(")", "\\)")


def text_page(lines, top=720):
    ops = ["BT", "/F1 14 Tf", "16 TL", f"72 {top} Td"]
    for line in lines:
        ops += [f"({escape(line)}) Tj", "T*"]
    ops.append("ET")
    return "\n".join(ops)


def build_pdf():
    pages = [
        (612, 792, text_page([
            "SynapseRead PDF fixture",
            "",
            "The quick brown fox jumps over the lazy dog.",
            "Pack my box with five dozen liquor jugs.",
            "How vexingly quick daft zebras jump!",
        ])),
        (612, 792, text_page([f"Filler line {n} on the second page." for n in range(1, 30)])),
        # A solid box, so a rectangle capture has known pixels to contain.
        (612, 792, "0.1 0.4 0.8 rg\n150 400 200 150 re\nf\n"
                   + text_page(["The third page has a blue box below this line."])),
        # A different page size, so anchors must normalize per page.
        (420, 595, text_page(["A smaller page.", "The final target sentence is here."], top=500)),
        # A non-embedded CJK font, which only renders if the CMap files can load.
        (612, 792, "BT\n/F2 18 Tf\n72 700 Td\n<6C49 5B57 76EE 6807>Tj\nET"),
    ]

    objects = {}
    objects[1] = b"<</Type/Catalog/Pages 2 0 R/Outlines 17 0 R>>"
    objects[3] = b"<</Type/Font/Subtype/Type1/BaseFont/Helvetica/Encoding/WinAnsiEncoding>>"
    objects[4] = (b"<</Type/Font/Subtype/Type0/BaseFont/STSong-Light/Encoding/UniGB-UCS2-H"
                  b"/DescendantFonts[5 0 R]>>")
    objects[5] = (b"<</Type/Font/Subtype/CIDFontType0/BaseFont/STSong-Light"
                  b"/CIDSystemInfo<</Registry(Adobe)/Ordering(GB1)/Supplement 2>>"
                  b"/FontDescriptor 6 0 R>>")
    objects[6] = (b"<</Type/FontDescriptor/FontName/STSong-Light/Flags 6"
                  b"/FontBBox[-25 -254 1000 880]/ItalicAngle 0/Ascent 880/Descent -120"
                  b"/CapHeight 880/StemV 93>>")
    kids = []
    next_id = 7
    for index, (width, height, content) in enumerate(pages):
        page_id, content_id = next_id, next_id + 1
        next_id += 2
        kids.append(f"{page_id} 0 R")
        annots_entry = "/Annots[21 0 R 22 0 R 23 0 R]" if index == 0 else ""
        objects[page_id] = (
            f"<</Type/Page/Parent 2 0 R/MediaBox[0 0 {width} {height}]"
            f"/Resources<</Font<</F1 3 0 R/F2 4 0 R>>>>{annots_entry}/Contents {content_id} 0 R>>"
        ).encode()
        data = content.encode("latin-1")
        objects[content_id] = b"<</Length %d>>\nstream\n%s\nendstream" % (len(data), data)
    objects[2] = f"<</Type/Pages/Kids[{' '.join(kids)}]/Count {len(pages)}>>".encode()
    # Embedded outline tree with a nested entry (Pages 1, 3, and 4 are objects 7, 11, and 13).
    objects[17] = b"<</Type/Outlines/First 18 0 R/Last 20 0 R/Count 3>>"
    objects[18] = (
        b"<</Title(Part One)/Parent 17 0 R/Next 20 0 R"
        b"/First 19 0 R/Last 19 0 R/Count 1/Dest[7 0 R /XYZ 0 792 null]>>"
    )
    objects[19] = b"<</Title(Blue Box Section)/Parent 18 0 R/Dest[11 0 R /XYZ 0 792 null]>>"
    objects[20] = b"<</Title(Part Two)/Parent 17 0 R/Prev 18 0 R/Dest[13 0 R /XYZ 0 595 null]>>"
    # Page 1 annotations: internal link partway down Page 4, an embedded Highlight
    # with a note, and an unsupported Stamp.
    objects[21] = (
        b"<</Type/Annot/Subtype/Link/Rect[72 620 260 640]/Border[0 0 0]"
        b"/Dest[13 0 R /XYZ 0 520 null]>>"
    )
    objects[22] = (
        b"<</Type/Annot/Subtype/Highlight/Rect[72 670 300 688]"
        b"/QuadPoints[72 688 300 688 72 670 300 670]/C[1 0.85 0.2]"
        b"/T(Reviewer)/Contents(Embedded PDF review note)>>"
    )
    objects[23] = b"<</Type/Annot/Subtype/Stamp/Rect[420 700 520 740]/Name/Draft>>"
    return serialize_pdf(objects)


def build_labelled_pdf():
    """Six pages printed i, ii, 1, 2, 3, 4: front matter, then the body from 1."""
    labels = ["i", "ii", "1", "2", "3", "4"]
    objects = {}
    # /PageLabels: lower-case roman from the first page, decimal from the third.
    objects[1] = b"<</Type/Catalog/Pages 2 0 R/PageLabels<</Nums[0<</S/r>>2<</S/D>>]>>>>"
    objects[3] = b"<</Type/Font/Subtype/Type1/BaseFont/Helvetica/Encoding/WinAnsiEncoding>>"
    kids = []
    next_id = 4
    for index, label in enumerate(labels):
        page_id, content_id = next_id, next_id + 1
        next_id += 2
        kids.append(f"{page_id} 0 R")
        objects[page_id] = (
            b"<</Type/Page/Parent 2 0 R/MediaBox[0 0 612 792]"
            b"/Resources<</Font<</F1 3 0 R>>>>/Contents %d 0 R>>" % content_id
        )
        data = text_page([f"Labelled fixture, printed page {label}",
                          f"Physical page {index + 1} of {len(labels)}."]).encode("latin-1")
        objects[content_id] = b"<</Length %d>>\nstream\n%s\nendstream" % (len(data), data)
    objects[2] = f"<</Type/Pages/Kids[{' '.join(kids)}]/Count {len(labels)}>>".encode()
    return serialize_pdf(objects)


def build_footnotes_pdf():
    """Footnote markers linked to their notes (#49), and a link on words that jumps."""
    def run(x, y, size, text):
        return f"BT /F1 {size} Tf {x} {y} Td ({escape(text)}) Tj ET"

    page_one = "\n".join([
        run(72, 720, 14, "A claim that needs a source."), run(300, 726, 9, "1"),
        run(72, 700, 14, "A second claim, noted below."), run(300, 706, 9, "2"),
        run(72, 680, 14, "An endnote is kept for later."), run(300, 686, 9, "3"),
        run(72, 640, 14, "Read the endnotes on page two."),
        # The foot of the page: two notes, the first over two lines.
        run(72, 103, 7, "1"), run(80, 100, 10, "The first footnote, at the foot of page one."),
        run(80, 88, 10, "It wraps onto a second line."),
        # Markup in a PDF's text is only ever text.
        run(72, 77, 7, "2"), run(80, 74, 10, "A second note <img src=x onerror=alert(1)> stays apart."),
    ])
    page_two = "\n".join([
        run(72, 720, 14, "Endnotes"),
        run(72, 703, 7, "3"), run(80, 700, 10, "The endnote on page two sits under a heading."),
    ])
    objects = {}
    objects[1] = b"<</Type/Catalog/Pages 2 0 R>>"
    objects[3] = b"<</Type/Font/Subtype/Type1/BaseFont/Helvetica/Encoding/WinAnsiEncoding>>"
    # Pages are objects 4 and 6, their contents 5 and 7; links 8 to 11.
    for page_id, content in ((4, page_one), (6, page_two)):
        annots = "/Annots[8 0 R 9 0 R 10 0 R 11 0 R]" if page_id == 4 else ""
        objects[page_id] = (
            f"<</Type/Page/Parent 2 0 R/MediaBox[0 0 612 792]"
            f"/Resources<</Font<</F1 3 0 R>>>>{annots}/Contents {page_id + 1} 0 R>>"
        ).encode()
        data = content.encode("latin-1")
        objects[page_id + 1] = b"<</Length %d>>\nstream\n%s\nendstream" % (len(data), data)
    objects[2] = b"<</Type/Pages/Kids[4 0 R 6 0 R]/Count 2>>"
    link = "<</Type/Annot/Subtype/Link/Rect[{}]/Border[0 0 0]/Dest[{} 0 R /XYZ 0 {} null]>>"
    objects[8] = link.format("296 722 308 736", 4, 112).encode()
    objects[9] = link.format("296 702 308 716", 4, 86).encode()
    objects[10] = link.format("296 682 308 696", 6, 712).encode()
    objects[11] = link.format("72 636 300 654", 6, 740).encode()
    return serialize_pdf(objects)


def serialize_pdf(objects, extra_trailer=b""):
    out = bytearray(b"%PDF-1.7\n%\xe2\xe3\xcf\xd3\n")
    offsets = {}
    for number in sorted(objects):
        offsets[number] = len(out)
        out += b"%d 0 obj\n%s\nendobj\n" % (number, objects[number])
    xref = len(out)
    out += b"xref\n0 %d\n0000000000 65535 f \n" % (len(objects) + 1)
    for number in sorted(objects):
        out += b"%010d 00000 n \n" % offsets[number]
    out += (
        b"trailer\n<</Size %d/Root 1 0 R%s>>\nstartxref\n%d\n%%%%EOF\n"
        % (len(objects) + 1, extra_trailer, xref)
    )
    return bytes(out)


PDF_PASSWORD_PADDING = bytes([
    0x28, 0xBF, 0x4E, 0x5E, 0x4E, 0x75, 0x8A, 0x41,
    0x64, 0x00, 0x4E, 0x56, 0xFF, 0xFA, 0x01, 0x08,
    0x2E, 0x2E, 0x00, 0xB6, 0xD0, 0x68, 0x3E, 0x80,
    0x2F, 0x0C, 0xA9, 0xFE, 0x64, 0x53, 0x69, 0x7A,
])


def _rc4(key, data):
    s = list(range(256))
    j = 0
    for i in range(256):
        j = (j + s[i] + key[i % len(key)]) & 0xFF
        s[i], s[j] = s[j], s[i]
    i = 0
    j = 0
    out = bytearray(len(data))
    for idx, byte in enumerate(data):
        i = (i + 1) & 0xFF
        j = (j + s[i]) & 0xFF
        s[i], s[j] = s[j], s[i]
        out[idx] = byte ^ s[(s[i] + s[j]) & 0xFF]
    return bytes(out)


def _pad_pdf_password(password):
    return (password.encode("latin-1") + PDF_PASSWORD_PADDING)[:32]


def _encrypt_pdf_object(file_key, obj_num, data):
    obj_key = hashlib.md5(file_key + struct.pack("<I", obj_num)[:3] + b"\x00\x00").digest()[:16]
    return _rc4(obj_key, data)


def build_protected_pdf(user_password="synapse-secret", owner_password="synapse-owner"):
    """Small RC4-128 password-protected PDF fixture (#201).

    Uses Standard Security Handler V=2, R=3 (PDF 1.4+) so pdf.js requires a password
    and decrypts it cleanly in its worker with no external generator dependencies.
    """
    file_id = hashlib.md5(b"synapseread-protected-pdf-fixture-v1").digest()
    permissions = -4  # All user permissions allowed; only opening requires the password.

    # Algorithm 3.3 (O value)
    owner_hash = hashlib.md5(_pad_pdf_password(owner_password)).digest()
    for _ in range(50):
        owner_hash = hashlib.md5(owner_hash).digest()
    owner_key = owner_hash[:16]
    o_value = _rc4(owner_key, _pad_pdf_password(user_password))
    for i in range(1, 20):
        o_value = _rc4(bytes(b ^ i for b in owner_key), o_value)

    # Algorithm 3.2 (16-byte file encryption key)
    key_hash = hashlib.md5(
        _pad_pdf_password(user_password)
        + o_value
        + struct.pack("<i", permissions)
        + file_id
    ).digest()
    for _ in range(50):
        key_hash = hashlib.md5(key_hash[:16]).digest()
    file_key = key_hash[:16]

    # Algorithm 3.5 (U value)
    u_seed = hashlib.md5(PDF_PASSWORD_PADDING + file_id).digest()
    u_value = _rc4(file_key, u_seed)
    for i in range(1, 20):
        u_value = _rc4(bytes(b ^ i for b in file_key), u_value)
    u_value += b"\x00" * 16

    pages = [
        (612, 792, text_page([
            "Protected Course Reader",
            "",
            "Unlocked passage on the first page.",
            "Highlights and excerpts work after decryption.",
        ])),
        (612, 792, "0.1 0.5 0.3 rg\n140 420 200 140 re\nf\n"
                   + text_page([
                       "Second protected page",
                       "Protected target sentence for search and jump.",
                   ])),
    ]

    objects = {}
    objects[1] = b"<</Type/Catalog/Pages 2 0 R>>"
    objects[3] = b"<</Type/Font/Subtype/Type1/BaseFont/Helvetica/Encoding/WinAnsiEncoding>>"
    kids = []
    next_id = 4
    for width, height, content in pages:
        page_id, content_id = next_id, next_id + 1
        next_id += 2
        kids.append(f"{page_id} 0 R")
        objects[page_id] = (
            f"<</Type/Page/Parent 2 0 R/MediaBox[0 0 {width} {height}]"
            f"/Resources<</Font<</F1 3 0 R>>>>/Contents {content_id} 0 R>>"
        ).encode()
        encrypted_stream = _encrypt_pdf_object(file_key, content_id, content.encode("latin-1"))
        objects[content_id] = (
            b"<</Length %d>>\nstream\n%s\nendstream" % (len(encrypted_stream), encrypted_stream)
        )
    objects[2] = f"<</Type/Pages/Kids[{' '.join(kids)}]/Count {len(pages)}>>".encode()

    info_id = next_id
    next_id += 1
    encrypted_title = _encrypt_pdf_object(file_key, info_id, b"Protected Course Reader")
    objects[info_id] = b"<</Title<%s>>>" % encrypted_title.hex().upper().encode()

    encrypt_id = next_id
    objects[encrypt_id] = (
        b"<</Filter/Standard/V 2/R 3/Length 128/P %d/O<%s>/U<%s>>>"
        % (permissions, o_value.hex().upper().encode(), u_value.hex().upper().encode())
    )

    id_hex = file_id.hex().upper().encode()
    extra_trailer = b"/Info %d 0 R/Encrypt %d 0 R/ID[<%s><%s>]" % (
        info_id,
        encrypt_id,
        id_hex,
        id_hex,
    )
    return serialize_pdf(objects, extra_trailer=extra_trailer)


def tiny_png():
    def chunk(tag, data):
        body = tag + data
        return struct.pack(">I", len(data)) + body + struct.pack(">I", zlib.crc32(body))

    header = struct.pack(">IIBBBBB", 8, 8, 8, 2, 0, 0, 0)
    raw = b"".join(b"\x00" + b"\x20\x80\x40" * 8 for _ in range(8))
    return (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", header)
            + chunk(b"IDAT", zlib.compress(raw, 9)) + chunk(b"IEND", b""))


def chapter(title, body):
    return f"""<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml"><head><title>{title}</title>
<link rel="stylesheet" type="text/css" href="style.css"/></head>
<body>{body}</body></html>
"""


def build_epub():
    filler = "".join(f"<p>Filler paragraph {n} keeps this chapter long.</p>" for n in range(1, 60))
    files = {
        "META-INF/container.xml": """<?xml version="1.0"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
<rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
</rootfiles></container>
""",
        "OEBPS/content.opf": """<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="id">
<metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
<dc:identifier id="id">synapseread-fixture</dc:identifier>
<dc:title>SynapseRead EPUB fixture</dc:title><dc:language>en</dc:language>
<meta property="dcterms:modified">2026-01-01T00:00:00Z</meta></metadata>
<manifest>
<item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
<item id="ch1" href="chapter1.xhtml" media-type="application/xhtml+xml" properties="scripted"/>
<item id="ch2" href="chapter2.xhtml" media-type="application/xhtml+xml"/>
<item id="css" href="style.css" media-type="text/css"/>
<item id="img" href="box.png" media-type="image/png"/>
</manifest>
<spine><itemref idref="ch1"/><itemref idref="ch2"/></spine>
</package>
""",
        "OEBPS/nav.xhtml": chapter("Contents", """<nav xmlns:epub="http://www.idpf.org/2007/ops"
epub:type="toc"><ol><li><a href="chapter1.xhtml">One</a><ol><li><a href="chapter1.xhtml#section-1-1">Section 1.1</a></li></ol></li>
<li><a href="chapter2.xhtml">Two</a></li></ol></nav>"""),
        # The script stands in for a hostile book: it must never run.
        "OEBPS/chapter1.xhtml": chapter("One", """<h1>Chapter One</h1>
<script>try { window.parent.__bookScriptRan = true; } catch (e) {}
document.documentElement.setAttribute('data-book-script-ran', 'true');</script>
<p><a href="chapter2.xhtml">Go to Chapter Two</a></p>
<p>The quick brown fox jumps over the lazy dog.</p>
<p>Café, 汉字, and 😀 sit in this second paragraph.</p>
<p>A “curly quote” — an em dash, and we co­operate across a break.
An end-of-line hyphen-
ated word wraps in this paragraph.</p>
<p><img src="box.png" alt="a small box"/></p>
<p><img src="missing.png" alt="" onerror="document.documentElement.setAttribute('data-book-handler-ran', 'true')"/></p>""" + filler + """<h2 id="section-1-1">Section 1.1</h2>"""),
        "OEBPS/chapter2.xhtml": chapter("Two", """<h1>Chapter Two</h1>
<p>The final target sentence is in the second chapter.</p>""" + filler),
        "OEBPS/style.css": "body { font-family: serif; line-height: 1.4; } h1 { color: #204080; }\n",
    }
    path = OUT / "sample.epub"
    with zipfile.ZipFile(path, "w") as archive:
        # The EPUB spec requires this entry first, stored, with no extra fields.
        info = zipfile.ZipInfo("mimetype", date_time=(2026, 1, 1, 0, 0, 0))
        archive.writestr(info, "application/epub+zip", zipfile.ZIP_STORED)
        for name, content in files.items():
            info = zipfile.ZipInfo(name, date_time=(2026, 1, 1, 0, 0, 0))
            archive.writestr(info, content.encode(), zipfile.ZIP_DEFLATED)
        info = zipfile.ZipInfo("OEBPS/box.png", date_time=(2026, 1, 1, 0, 0, 0))
        archive.writestr(info, tiny_png(), zipfile.ZIP_STORED)


def write_epub(path, files, images=()):
    with zipfile.ZipFile(path, "w") as archive:
        # The EPUB spec requires this entry first, stored, with no extra fields.
        info = zipfile.ZipInfo("mimetype", date_time=(2026, 1, 1, 0, 0, 0))
        archive.writestr(info, "application/epub+zip", zipfile.ZIP_STORED)
        for name, content in files.items():
            info = zipfile.ZipInfo(name, date_time=(2026, 1, 1, 0, 0, 0))
            archive.writestr(info, content.encode(), zipfile.ZIP_DEFLATED)
        for name, content in images:
            info = zipfile.ZipInfo(name, date_time=(2026, 1, 1, 0, 0, 0))
            archive.writestr(info, content, zipfile.ZIP_STORED)


# Ten short front-matter files, then three chapters of very different lengths: by
# spine file Chapter One opens at 10/13 (77%) of the book, by text at about 2% (#52).
UNEVEN_FRONT_MATTER = [
    ("cover", "Cover", '<p><img src="box.png" alt="Cover"/></p>'),
    ("half-title", "Half Title", "<p>Uneven Lengths</p>"),
    ("frontispiece", "Frontispiece", "<p>A drawing of a long road.</p>"),
    ("title", "Title Page", "<h1>Uneven Lengths</h1><p>A SynapseRead fixture</p>"),
    ("copyright", "Copyright", "<p>Copyright 2026. Made for tests.</p>"),
    ("dedication", "Dedication", "<p>For every reader at 25%.</p>"),
    ("epigraph", "Epigraph", "<p>Not all chapters are equal.</p>"),
    ("contents", "Contents Page", "<p>Chapter One, Two, Three.</p>"),
    ("foreword", "Foreword", "<p>A very short foreword.</p>"),
    ("preface", "Preface", "<p>An even shorter preface.</p>"),
]
# (id, title, paragraphs): each paragraph is 60 characters of text.
UNEVEN_CHAPTERS = [
    ("chapter-one", "Chapter One", 100),
    ("chapter-two", "Chapter Two", 20),
    ("chapter-three", "Chapter Three", 240),
]


def build_uneven_epub():
    files = {
        "META-INF/container.xml": """<?xml version="1.0"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
<rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
</rootfiles></container>
""",
    }
    manifest = ['<item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>',
                '<item id="img" href="box.png" media-type="image/png"/>']
    spine = []
    toc = []
    for ident, title, body in UNEVEN_FRONT_MATTER:
        files[f"OEBPS/{ident}.xhtml"] = chapter(title, body)
        manifest.append(f'<item id="{ident}" href="{ident}.xhtml" media-type="application/xhtml+xml"/>')
        spine.append(f'<itemref idref="{ident}"/>')
    toc.append('<li><a href="title.xhtml">Title Page</a></li>')
    for ident, title, paragraphs in UNEVEN_CHAPTERS:
        # "Paragraph 001 of Chapter One keeps this text long enough." padded to 60.
        body = f"<h1>{title}</h1>" + "".join(
            f"<p>{f'Paragraph {n:03d} of {title} adds to its length.'.ljust(60, '.')}</p>"
            for n in range(1, paragraphs + 1)
        )
        files[f"OEBPS/{ident}.xhtml"] = chapter(title, body)
        manifest.append(f'<item id="{ident}" href="{ident}.xhtml" media-type="application/xhtml+xml"/>')
        spine.append(f'<itemref idref="{ident}"/>')
        toc.append(f'<li><a href="{ident}.xhtml">{title}</a></li>')
    files["OEBPS/content.opf"] = f"""<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="id">
<metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
<dc:identifier id="id">synapseread-uneven-fixture</dc:identifier>
<dc:title>Uneven Lengths</dc:title><dc:language>en</dc:language>
<meta property="dcterms:modified">2026-01-01T00:00:00Z</meta></metadata>
<manifest>
{chr(10).join(manifest)}
</manifest>
<spine>{"".join(spine)}</spine>
</package>
"""
    files["OEBPS/nav.xhtml"] = chapter("Contents", f"""<nav xmlns:epub="http://www.idpf.org/2007/ops"
epub:type="toc"><ol>{"".join(toc)}</ol></nav>""")
    write_epub(OUT / "sample-uneven.epub", files, [("OEBPS/box.png", tiny_png())])


def note_chapter(title, body):
    return f"""<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">
<head><title>{title}</title></head>
<body>{body}</body></html>
"""


def build_footnotes_epub():
    """Footnote references, a short in-chapter target, and a long one (#49)."""
    long_part = "".join(f"<p>Long part paragraph {n} is more than a note.</p>" for n in range(1, 40))
    files = {
        "META-INF/container.xml": """<?xml version="1.0"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
<rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
</rootfiles></container>
""",
        "OEBPS/content.opf": """<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="id">
<metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
<dc:identifier id="id">synapseread-footnotes-fixture</dc:identifier>
<dc:title>Footnotes</dc:title><dc:language>en</dc:language>
<meta property="dcterms:modified">2026-01-01T00:00:00Z</meta></metadata>
<manifest>
<item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
<item id="ch1" href="chapter1.xhtml" media-type="application/xhtml+xml"/>
<item id="ch2" href="chapter2.xhtml" media-type="application/xhtml+xml"/>
<item id="notes" href="notes.xhtml" media-type="application/xhtml+xml" properties="scripted"/>
</manifest>
<spine><itemref idref="ch1"/><itemref idref="ch2"/><itemref idref="notes"/></spine>
</package>
""",
        "OEBPS/nav.xhtml": note_chapter("Contents", """<nav epub:type="toc"><ol>
<li><a href="chapter1.xhtml">One</a></li><li><a href="chapter2.xhtml">Two</a></li>
<li><a href="notes.xhtml">Notes</a></li></ol></nav>"""),
        "OEBPS/chapter1.xhtml": note_chapter("One", """<h1>Chapter One</h1>
<p>A footnoted claim<a epub:type="noteref" id="ref1" href="notes.xhtml#fn1">1</a> opens the book.</p>
<p>A hostile note<a epub:type="noteref" id="ref2" href="notes.xhtml#fn2">2</a> follows it.</p>
<p>An aside<a id="ref3" href="#aside">*</a> is linked without saying it is a note.</p>
<p>See <a id="ref4" href="chapter2.xhtml#long-part">the long part</a> for more.</p>
<p id="aside">The aside is a short paragraph in the same chapter.</p>"""),
        "OEBPS/chapter2.xhtml": note_chapter("Two", """<h1>Chapter Two</h1>
<section id="long-part"><h2>The Long Part</h2>""" + long_part + "</section>"),
        # The second note stands in for a hostile book: its markup must stay inert text.
        "OEBPS/notes.xhtml": note_chapter("Notes", """<h1>Notes</h1>
<aside epub:type="footnote" id="fn1"><p><a epub:type="backlink" href="chapter1.xhtml#ref1">1.</a>
The first footnote explains the claim.</p></aside>
<aside epub:type="footnote" id="fn2"><p><b>Bold</b> words<img src="missing.png" alt=""
onerror="window.parent.__peekHandlerRan = true"/><script>window.parent.__peekScriptRan = true;</script>
and &lt;img src=x onerror=alert(1)&gt; stay text.</p></aside>"""),
    }
    write_epub(OUT / "sample-footnotes.epub", files)


def build_shared_xhtml_epub():
    """Four chapters (and a nested section) inside one XHTML file targeted by #fragment TOC entries (#125, #256)."""
    def filler(prefix, count):
        return "".join(
            f"<p>{prefix} paragraph {n:02d} carries enough narrative prose across multiple lines to fill several paginated columns and spreads inside the shared XHTML document, ensuring chapter and section boundaries land on distinct pages.</p>\n"
            for n in range(1, count + 1)
        )

    files = {
        "META-INF/container.xml": """<?xml version="1.0"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
<rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
</rootfiles></container>
""",
        "OEBPS/content.opf": """<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="id">
<metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
<dc:identifier id="id">synapseread-shared-xhtml-fixture</dc:identifier>
<dc:title>Shared Chapters Fixture</dc:title><dc:language>en</dc:language>
<meta property="dcterms:modified">2026-01-01T00:00:00Z</meta></metadata>
<manifest>
<item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
<item id="ch1" href="chapter1.xhtml" media-type="application/xhtml+xml"/>
</manifest>
<spine><itemref idref="ch1"/></spine>
</package>
""",
        "OEBPS/nav.xhtml": note_chapter("Contents", """<nav epub:type="toc"><ol>
<li><a href="chapter1.xhtml#arrival">Chapter One: Arrival</a></li>
<li><a href="chapter1.xhtml#departure">Chapter Two: Departure</a></li>
<li><a href="chapter1.xhtml#crossing">Chapter Three: Crossing</a>
<ol><li><a href="chapter1.xhtml#open-sea">Section 3.2: Open Sea</a></li></ol></li>
<li><a href="chapter1.xhtml#landfall">Chapter Four: Landfall</a></li>
</ol></nav>"""),
        "OEBPS/chapter1.xhtml": note_chapter("Shared Chapters", f"""<section id="arrival">
<h1>Chapter One: Arrival</h1>
<p>Arrival harbor passage opens the first chapter inside the shared file.</p>
{filler("Arrival", 30)}</section>
<section id="departure">
<h1>Chapter Two: Departure</h1>
<p>Departure voyage passage opens the second chapter inside the same file.</p>
{filler("Departure", 30)}</section>
<section id="crossing">
<h1>Chapter Three: Crossing</h1>
<p>Crossing passage begins the third chapter inside the shared file.</p>
{filler("Crossing", 24)}<h2 id="open-sea">Section 3.2: Open Sea</h2>
<p>Open sea passage opens the nested subsection inside chapter three.</p>
{filler("Open sea", 28)}<p>Final crossing passage concludes chapter three before landfall.</p>
</section>
<section id="landfall">
<h1>Chapter Four: Landfall</h1>
<p>Landfall beacon passage opens the fourth chapter inside the shared file.</p>
{filler("Landfall", 30)}</section>"""),
    }
    write_epub(OUT / "sample-shared-xhtml.epub", files)


def build_rtl_epub():
    """Two-chapter Arabic EPUB 3 with right-to-left page progression (#249)."""
    def rtl_chapter(title, body):
        return f"""<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" dir="rtl" lang="ar" xml:lang="ar">
<head><title>{title}</title></head>
<body>{body}</body></html>
"""

    ch1_paragraphs = "".join(
        f"<p>الفقرة رقم {n} من الفصل الأول تصف رحلة القارئ من اليمين إلى اليسار عبر صفحات الكتاب العربي بنص كافٍ لملء عدة صفحات متتالية.</p>"
        for n in range(1, 46)
    )
    ch2_paragraphs = "".join(
        f"<p>الفقرة رقم {n} من الفصل الثاني تتابع السرد العربي وتتحقق من الانتقال السليم بين الفصول في الاتجاه من اليمين إلى اليسار.</p>"
        for n in range(1, 21)
    )
    files = {
        "META-INF/container.xml": """<?xml version="1.0"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
<rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
</rootfiles></container>
""",
        "OEBPS/content.opf": """<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="id">
<metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
<dc:identifier id="id">synapseread-rtl-fixture</dc:identifier>
<dc:title>كتاب تجريبي</dc:title><dc:language>ar</dc:language>
<meta property="dcterms:modified">2026-01-01T00:00:00Z</meta></metadata>
<manifest>
<item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
<item id="ch1" href="chapter1.xhtml" media-type="application/xhtml+xml"/>
<item id="ch2" href="chapter2.xhtml" media-type="application/xhtml+xml"/>
</manifest>
<spine page-progression-direction="rtl"><itemref idref="ch1"/><itemref idref="ch2"/></spine>
</package>
""",
        "OEBPS/nav.xhtml": rtl_chapter(
            "الفهرس",
            """<nav xmlns:epub="http://www.idpf.org/2007/ops" epub:type="toc"><ol>
<li><a href="chapter1.xhtml">الفصل الأول</a></li>
<li><a href="chapter2.xhtml">الفصل الثاني</a></li>
</ol></nav>""",
        ),
        "OEBPS/chapter1.xhtml": rtl_chapter("الفصل الأول", f"<h1>الفصل الأول</h1>{ch1_paragraphs}"),
        "OEBPS/chapter2.xhtml": rtl_chapter("الفصل الثاني", f"<h1>الفصل الثاني</h1>{ch2_paragraphs}"),
    }
    write_epub(OUT / "sample-rtl.epub", files)


def build_vertical_epub():
    """Two-chapter Japanese vertical-rl EPUB 3 (#249)."""
    def vertical_chapter(title, body):
        return f"""<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" lang="ja" xml:lang="ja">
<head><title>{title}</title><link rel="stylesheet" type="text/css" href="style.css"/></head>
<body>{body}</body></html>
"""

    ch1_paragraphs = "".join(
        f"<p>第一章の第{n}段落です。縦書きの日本語書籍では右から左へページが進み、戻る操作で前のページへ自然に戻れる必要があります。</p>"
        for n in range(1, 46)
    )
    ch2_paragraphs = "".join(
        f"<p>第二章の第{n}段落です。章の境界を越えて次章へ進み、さらに逆方向へ戻って第一章の末尾ページに着地することを確認します。</p>"
        for n in range(1, 21)
    )
    files = {
        "META-INF/container.xml": """<?xml version="1.0"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
<rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
</rootfiles></container>
""",
        "OEBPS/content.opf": """<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="id">
<metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
<dc:identifier id="id">synapseread-vertical-fixture</dc:identifier>
<dc:title>縦書きテスト</dc:title><dc:language>ja</dc:language>
<meta property="dcterms:modified">2026-01-01T00:00:00Z</meta></metadata>
<manifest>
<item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
<item id="ch1" href="chapter1.xhtml" media-type="application/xhtml+xml"/>
<item id="ch2" href="chapter2.xhtml" media-type="application/xhtml+xml"/>
<item id="css" href="style.css" media-type="text/css"/>
</manifest>
<spine page-progression-direction="rtl"><itemref idref="ch1"/><itemref idref="ch2"/></spine>
</package>
""",
        "OEBPS/style.css": "html { writing-mode: vertical-rl; -webkit-writing-mode: vertical-rl; }\n",
        "OEBPS/nav.xhtml": vertical_chapter(
            "目次",
            """<nav xmlns:epub="http://www.idpf.org/2007/ops" epub:type="toc"><ol>
<li><a href="chapter1.xhtml">第一章</a></li>
<li><a href="chapter2.xhtml">第二章</a></li>
</ol></nav>""",
        ),
        "OEBPS/chapter1.xhtml": vertical_chapter("第一章", f"<h1>第一章</h1>{ch1_paragraphs}"),
        "OEBPS/chapter2.xhtml": vertical_chapter("第二章", f"<h1>第二章</h1>{ch2_paragraphs}"),
    }
    write_epub(OUT / "sample-vertical.epub", files)


def build_rtl_txt():
    """Mixed Arabic, Hebrew, and English text lines for per-line bidi direction (#249)."""
    lines = [
        "هذا هو السطر الأول باللغة العربية وينتهي بنقطة.",
        "שורה זו כתובה בעברית ומסתיימת בנקודה.",
        "This English line stays left to right and ends with a period.",
        "سطر عربي آخر يتضمن كلمة English في المنتصف وينتهي بنقطة.",
        "Another LTR line with عربي inside keeps left-to-right base direction.",
    ]
    (OUT / "sample-rtl.txt").write_text("\n".join(lines) + "\n", encoding="utf-8")


def build_bilingual_epub():
    """Minimal spec-compliant EPUB 3 stacked bilingual fixture (#271, #275).

    Declares two distinct <dc:language> entries (en primary, zh-Hans secondary)
    and pairs headings, paragraphs, list items, blockquotes, plus <pre>, <ruby>,
    and a footnote anchor.
    """
    def bi_chapter(title, body):
        return f"""<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" lang="en" xml:lang="en">
<head><title>{title}</title><link rel="stylesheet" type="text/css" href="style.css"/></head>
<body>{body}</body></html>
"""

    ch1_body = """<h1 id="ch1-en">Chapter One: Dual Reading</h1>
<h1 id="ch1-zh" xml:lang="zh-Hans" lang="zh-Hans">第一章：双语阅读</h1>
<p id="p1-en">The luminous orbital beacon guides ships across the silent strait.<a id="ref1" epub:type="noteref" href="#fn1">1</a><a id="ref-trans" epub:type="noteref" href="#fn-trans">2</a></p>
<p id="p1-zh" class="authored-zh" xml:lang="zh-Hans" lang="zh-Hans">明亮的轨道信标指引船只穿越寂静的海峡。</p>
<p id="p2-en">A second original sentence with ruby annotation <ruby>漢字<rp>(</rp><rt>かんじ</rt><rp>)</rp></ruby> stays intact.</p>
<p id="p2-zh" xml:lang="zh-Hans" lang="zh-Hans">包含注音符号的第二段译文保持自然间距。</p>
<p id="p-inline-en">A <span lang="en">Pod</span> schedules containers onto cluster nodes.</p>
<p id="p-inline-zh" xml:lang="zh-Hans" lang="zh-Hans">一个 <span lang="en">Pod</span> 将多个容器调度到集群节点上。</p>
<p id="p-orig-foreign">An original sentence citing <span id="inline-foreign-zh" xml:lang="zh-Hans" lang="zh-Hans">航标</span> stays untouched.</p>
<p id="p-link-en">See the <a id="link-to-zh" href="chapter2.xhtml#c2-anchor-zh">translated harbor note</a> in Chapter Two.</p>
<blockquote id="q-en"><p>Knowledge grows clearest when two voices sit side by side.</p></blockquote>
<blockquote id="q-zh" xml:lang="zh-Hans" lang="zh-Hans"><p>当两种语言并肩呈现时，理解会更加清晰。</p></blockquote>
<ul>
<li id="li1-en">First original bullet point.</li>
<li id="li1-zh" xml:lang="zh-Hans" lang="zh-Hans">第一条译文要点。</li>
<li id="li-shared">Shared item original.<br id="li-shared-br"/><span id="li-shared-zh" xml:lang="zh-Hans" lang="zh-Hans">共享条目译文。</span></li>
</ul>
<ul id="ul-en">
<li>Translated list original entry.</li>
</ul>
<ul id="ul-zh" xml:lang="zh-Hans" lang="zh-Hans">
<li>整段译文列表条目。</li>
</ul>
<table id="tbl-en">
<tr><th>Term</th><th>Role</th></tr>
<tr><td>Beacon</td><td>Guides vessels</td></tr>
</table>
<table id="tbl-zh" xml:lang="zh-Hans" lang="zh-Hans">
<tr><th>术语</th><th>作用</th></tr>
<tr><td>信标</td><td>引导船只</td></tr>
</table>
<div id="dark-callout" class="dark-callout">
<p id="dark-callout-en">Dark box note stays legible in every theme.</p>
<p id="dark-callout-zh" xml:lang="zh-Hans" lang="zh-Hans">深色提示框中的译文在所有主题下都保持清晰可读。</p>
</div>
<table id="dark-header-tbl">
<thead>
<tr>
<th id="dark-th-en" class="dark-th">Signal</th>
<th id="dark-th-zh" class="dark-th" xml:lang="zh-Hans" lang="zh-Hans">信号</th>
</tr>
</thead>
<tbody>
<tr><td>Beacon</td><td xml:lang="zh-Hans" lang="zh-Hans">信标</td></tr>
</tbody>
</table>
<pre id="code-sample"><code>const mode = "bilingual";</code></pre>
<aside id="fn1" epub:type="footnote"><p>Footnote explanation for bilingual testing.</p><p xml:lang="zh-Hans" lang="zh-Hans">用于双语测试的脚注译文。</p></aside>
<aside id="fn-trans" epub:type="footnote" xml:lang="zh-Hans" lang="zh-Hans"><p>译者注：仅在译文中出现的说明。</p></aside>"""

    ch2_leading = "".join(
        f"<p>Harbor log entry {n} records the steady tide, lantern watch, and wind heading across the outer breakwater.</p>\n"
        f'<p xml:lang="zh-Hans" lang="zh-Hans">港口日志第{n}条记录了外防波堤一带稳定的潮汐、灯火值守与风向变化。</p>\n'
        for n in range(1, 22)
    )
    ch2_trailing = "".join(
        f"<p>Evening ledger note {n} documents moored vessels and calm water along the inner quay.</p>\n"
        f'<p xml:lang="zh-Hans" lang="zh-Hans">傍晚账簿第{n}条记录了内码头停泊船只与平静水面。</p>\n'
        for n in range(1, 14)
    )
    ch2_body = f"""<h1 id="ch2-en">Chapter Two: Harbor Notes</h1>
<h1 id="ch2-zh" xml:lang="zh-Hans" lang="zh-Hans">第二章：港口札记</h1>
<p id="c2p1-en">Second chapter harbor lanterns shimmer above the pier.</p>
<p id="c2p1-zh" xml:lang="zh-Hans" lang="zh-Hans">第二章港口译文灯火在码头上空闪烁。</p>
{ch2_leading}<p id="c2-anchor-en"><span class="sr-hidden">Hidden inline prefix </span>Mid-chapter anchor original paragraph stays in viewport when hiding translation.</p>
<aside id="c2-hidden-attr-note" hidden="hidden">Hidden editor note between original and translation.</aside>
<p id="c2-hidden-css-note" class="css-hidden-note">CSS hidden editor note between original and translation.</p>
<p id="c2-hidden-vis-note" class="vis-hidden-note">Visibility hidden editor note between original and translation.</p>
<p id="c2-anchor-zh" xml:lang="zh-Hans" lang="zh-Hans">中段译文锚点用于验证隐藏译文时保持对应原文在视口内。</p>
<ul>
<li id="c2-shared-li">Shared harbor checklist item.<br id="c2-shared-br"/><span id="c2-shared-zh" xml:lang="zh-Hans" lang="zh-Hans">共享港口检查项译文。</span></li>
</ul>
{ch2_trailing}"""

    files = {
        "META-INF/container.xml": """<?xml version="1.0"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
<rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
</rootfiles></container>
""",
        "OEBPS/content.opf": """<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="id">
<metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
<dc:identifier id="id">synapseread-bilingual-fixture</dc:identifier>
<dc:title>Bilingual Study Reader</dc:title>
<dc:language>en</dc:language>
<dc:language>zh-Hans</dc:language>
<meta property="dcterms:modified">2026-01-01T00:00:00Z</meta></metadata>
<manifest>
<item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
<item id="ch1" href="chapter1.xhtml" media-type="application/xhtml+xml"/>
<item id="ch2" href="chapter2.xhtml" media-type="application/xhtml+xml"/>
<item id="css" href="style.css" media-type="text/css"/>
</manifest>
<spine><itemref idref="ch1"/><itemref idref="ch2"/></spine>
</package>
""",
        "OEBPS/style.css": (
            "p { margin-bottom: 16px; }\n"
            "p.authored-zh { color: #222222; }\n"
            ".dark-callout { background-color: #1b2a4a; color: #ffffff; padding: 12px; }\n"
            ".dark-th { background-color: #1b2a4a; color: #ffffff; }\n"
            ".css-hidden-note, .sr-hidden { display: none; }\n"
            ".vis-hidden-note { visibility: hidden; }\n"
        ),
        "OEBPS/nav.xhtml": bi_chapter(
            "Contents",
            """<nav xmlns:epub="http://www.idpf.org/2007/ops" epub:type="toc"><ol>
<li><a href="chapter1.xhtml">Chapter One: Dual Reading</a></li>
<li><a href="chapter2.xhtml">Chapter Two: Harbor Notes</a></li>
</ol></nav>""",
        ),
        "OEBPS/chapter1.xhtml": bi_chapter("Chapter One: Dual Reading", ch1_body),
        "OEBPS/chapter2.xhtml": bi_chapter("Chapter Two: Harbor Notes", ch2_body),
    }
    write_epub(OUT / "sample-bilingual.epub", files)


def build_anthology_epub():
    """Minimal EPUB 3 anthology fixture with both paired and unpaired chapters (#279).

    Declares two <dc:language> entries (en primary, fr secondary):
    - Chapter 1: paired English/French passages (bilingual chapter).
    - Chapter 2: standalone French letters with no English beside them (unpaired chapter).
    """
    def chapter_doc(title, body):
        return f"""<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" lang="en" xml:lang="en">
<head><title>{title}</title><link rel="stylesheet" type="text/css" href="style.css"/></head>
<body>{body}</body></html>
"""

    ch1_body = """<h1 id="anth-ch1-en">Part I: Paired Letters</h1>
<h1 id="anth-ch1-fr" xml:lang="fr" lang="fr">Première partie : Lettres bilingues</h1>
<p id="anth-p1-en">Consider how far your silence reaches across the winter sea.</p>
<p id="anth-p1-fr" xml:lang="fr" lang="fr">Considérez jusqu'où s'étend votre silence sur la mer d'hiver.</p>
<p id="anth-p2-en">Every harbor lantern recalls the promise written at dusk.</p>
<p id="anth-p2-fr" xml:lang="fr" lang="fr">Chaque lanterne du port rappelle la promesse écrite au crépuscule.</p>"""

    ch2_body = """<h1 id="anth-ch2-title">Part II: Lettres Portugaises (Original French)</h1>
<p id="anth-fr-1" xml:lang="fr" lang="fr">Considère, mon amour, jusqu'à quel excès tu as manqué de prévoyance.</p>
<p id="anth-fr-2" xml:lang="fr" lang="fr">Ah ! malheureux, tu as été trahi, et tu m'as trahie par des espérances trompeuses.</p>
<p id="anth-fr-3" xml:lang="fr" lang="fr">Une passion sur laquelle tu avais fait tant de projets de plaisirs ne te cause présentement qu'un mortel désespoir.</p>"""

    files = {
        "META-INF/container.xml": """<?xml version="1.0"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
<rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
</rootfiles></container>
""",
        "OEBPS/content.opf": """<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="id">
<metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
<dc:identifier id="id">synapseread-anthology-fixture</dc:identifier>
<dc:title>Bilingual Anthology Fixture</dc:title>
<dc:language>en</dc:language>
<dc:language>fr</dc:language>
<meta property="dcterms:modified">2026-01-01T00:00:00Z</meta></metadata>
<manifest>
<item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
<item id="ch1" href="chapter1.xhtml" media-type="application/xhtml+xml"/>
<item id="ch2" href="chapter2.xhtml" media-type="application/xhtml+xml"/>
<item id="css" href="style.css" media-type="text/css"/>
</manifest>
<spine><itemref idref="ch1"/><itemref idref="ch2"/></spine>
</package>
""",
        "OEBPS/style.css": "p { margin-bottom: 16px; }\n",
        "OEBPS/nav.xhtml": chapter_doc(
            "Contents",
            """<nav xmlns:epub="http://www.idpf.org/2007/ops" epub:type="toc"><ol>
<li><a href="chapter1.xhtml">Part I: Paired Letters</a></li>
<li><a href="chapter2.xhtml">Part II: Lettres Portugaises</a></li>
</ol></nav>""",
        ),
        "OEBPS/chapter1.xhtml": chapter_doc("Part I: Paired Letters", ch1_body),
        "OEBPS/chapter2.xhtml": chapter_doc("Part II: Lettres Portugaises", ch2_body),
    }
    write_epub(OUT / "sample-anthology.epub", files)


def main():
    OUT.mkdir(parents=True, exist_ok=True)
    (OUT / "sample.pdf").write_bytes(build_pdf())
    (OUT / "sample-labels.pdf").write_bytes(build_labelled_pdf())
    build_epub()
    build_uneven_epub()
    (OUT / "sample-footnotes.pdf").write_bytes(build_footnotes_pdf())
    (OUT / "sample-protected.pdf").write_bytes(build_protected_pdf())
    build_footnotes_epub()
    build_shared_xhtml_epub()
    build_rtl_epub()
    build_vertical_epub()
    build_rtl_txt()
    build_bilingual_epub()
    build_anthology_epub()


if __name__ == "__main__":
    main()

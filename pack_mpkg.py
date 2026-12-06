#!/usr/bin/env python3
"""
pack_mpkg.py - Pengemas Proyek Wallpaper Engine (.mpkg / PKGV0001)

Mengemas folder proyek hasil ekspor Layered Live Wallpaper Builder
(berisi project.json, index.html, player.js, config.json, preview.jpg,
dan folder assets/) ke dalam kontainer arsip biner .mpkg berformat
PKGV0001 yang kompatibel dengan Wallpaper Engine.

Penggunaan:
  python3 pack_mpkg.py <folder_proyek> [-o output.mpkg]
  python3 pack_mpkg.py --verify <file.mpkg>
  python3 pack_mpkg.py --unpack <file.mpkg> -o <folder_tujuan>
"""

import argparse
import json
import os
import struct
import sys
import tempfile
import zipfile
from pathlib import Path
from typing import List, Tuple

MAGIC = b"PKGV0001"
UINT32_MAX = 0xFFFFFFFF
REQUIRED_FILES = ("project.json", "index.html", "player.js", "config.json")


def write_len_prefixed_str(text: str) -> bytes:
    encoded = text.encode("utf-8")
    return struct.pack("<I", len(encoded)) + encoded


def read_len_prefixed_str(buf: bytes, pos: int) -> Tuple[str, int]:
    if pos + 4 > len(buf):
        raise ValueError("Header PKGV terpotong saat membaca panjang string.")
    (length,) = struct.unpack_from("<I", buf, pos)
    pos += 4
    if pos + length > len(buf):
        raise ValueError("Header PKGV terpotong saat membaca isi string.")
    text = buf[pos : pos + length].decode("utf-8")
    return text, pos + length


def validate_project_dir(project_dir: Path) -> None:
    if not project_dir.is_dir():
        raise FileNotFoundError(f"Direktori proyek tidak ditemukan: {project_dir}")

    missing = [f for f in REQUIRED_FILES if not (project_dir / f).is_file()]
    if missing:
        raise ValueError(
            f"File wajib Wallpaper Engine tidak ditemukan di {project_dir}: {', '.join(missing)}"
        )

    project_json_path = project_dir / "project.json"
    try:
        meta = json.loads(project_json_path.read_text(encoding="utf-8"))
    except json.JSONDecodeError as exc:
        raise ValueError(f"project.json bukan JSON yang valid: {exc}") from exc

    if meta.get("type") != "web":
        raise ValueError(f'project.json harus memiliki "type": "web", ditemukan: {meta.get("type")!r}')
    if not meta.get("file"):
        raise ValueError('project.json harus memiliki field "file" (mis. "index.html").')


def collect_files(project_dir: Path) -> List[Tuple[str, Path, int]]:
    entries: List[Tuple[str, Path, int]] = []
    total_size = 0

    for root, _, files in os.walk(project_dir):
        for name in sorted(files):
            full_path = Path(root) / name
            rel_path = full_path.relative_to(project_dir).as_posix()
            size = full_path.stat().st_size
            total_size += size
            if total_size > UINT32_MAX:
                raise OverflowError(
                    "Total ukuran aset melebihi batas kontainer PKGV 32-bit (4 GiB)."
                )
            entries.append((rel_path, full_path, size))

    entries.sort(key=lambda item: item[0])
    return entries


def pack_directory(project_dir: Path, output_path: Path) -> int:
    validate_project_dir(project_dir)
    entries = collect_files(project_dir)

    if not entries:
        raise ValueError("Direktori proyek kosong, tidak ada file untuk dikemas.")

    # Bangun tabel indeks (offset relatif terhadap awal bagian data payload)
    index_chunks: List[bytes] = []
    current_offset = 0
    for rel_path, _, size in entries:
        index_chunks.append(write_len_prefixed_str(rel_path))
        index_chunks.append(struct.pack("<II", current_offset, size))
        current_offset += size

    header_bytes = (
        write_len_prefixed_str(MAGIC.decode("ascii"))
        + struct.pack("<I", len(entries))
        + b"".join(index_chunks)
    )

    output_path.parent.mkdir(parents=True, exist_ok=True)
    with output_path.open("wb") as out_f:
        out_f.write(header_bytes)
        for _, full_path, _ in entries:
            with full_path.open("rb") as src_f:
                while True:
                    chunk = src_f.read(1024 * 1024)
                    if not chunk:
                        break
                    out_f.write(chunk)

    return len(entries)


def parse_mpkg(mpkg_path: Path) -> Tuple[str, List[Tuple[str, int, int]], int]:
    data = mpkg_path.read_bytes()
    pos = 0
    magic, pos = read_len_prefixed_str(data, pos)
    if not magic.startswith("PKGV"):
        raise ValueError(f"Magic header tidak valid: {magic!r} (seharusnya PKGVxxxx).")

    if pos + 4 > len(data):
        raise ValueError("Header PKGV terpotong pada entry_count.")
    (entry_count,) = struct.unpack_from("<I", data, pos)
    pos += 4

    entries: List[Tuple[str, int, int]] = []
    for _ in range(entry_count):
        rel_path, pos = read_len_prefixed_str(data, pos)
        if pos + 8 > len(data):
            raise ValueError(f"Tabel indeks terpotong pada entri {rel_path!r}.")
        offset, size = struct.unpack_from("<II", data, pos)
        pos += 8
        entries.append((rel_path, offset, size))

    data_base = pos
    for rel_path, offset, size in entries:
        if data_base + offset + size > len(data):
            raise ValueError(
                f"Payload entri {rel_path!r} (offset={offset}, size={size}) melewati akhir file."
            )

    return magic, entries, data_base


def unpack_mpkg(mpkg_path: Path, dest_dir: Path) -> int:
    _, entries, data_base = parse_mpkg(mpkg_path)
    raw = mpkg_path.read_bytes()
    dest_dir.mkdir(parents=True, exist_ok=True)
    resolved_dest = dest_dir.resolve()

    for rel_path, offset, size in entries:
        target = (resolved_dest / rel_path).resolve()
        if not str(target).startswith(str(resolved_dest) + os.sep) and target != resolved_dest:
            raise ValueError(f"Path tidak aman terdeteksi di arsip: {rel_path!r}")
        target.parent.mkdir(parents=True, exist_ok=True)
        start = data_base + offset
        target.write_bytes(raw[start : start + size])

    return len(entries)


def main() -> int:
    parser = argparse.ArgumentParser(
        description="Kemas folder/zip proyek Layered Live Wallpaper menjadi arsip .mpkg (PKGV0001)."
    )
    parser.add_argument("input_path", type=Path, help="Folder proyek, file .zip hasil ekspor, atau file .mpkg")
    parser.add_argument("-o", "--output", type=Path, help="Path file .mpkg keluaran atau folder tujuan unpack")
    parser.add_argument("--verify", action="store_true", help="Verifikasi dan tampilkan isi arsip .mpkg")
    parser.add_argument("--unpack", action="store_true", help="Ekstrak isi arsip .mpkg ke folder -o")

    args = parser.parse_args()

    try:
        if args.verify:
            magic, entries, data_base = parse_mpkg(args.input_path)
            print(f"[OK] Format: {magic} | Total File: {len(entries)} | Data Offset: {data_base} byte")
            for rel_path, offset, size in entries:
                print(f"  - {rel_path:<40} offset={offset:<10} size={size}")
            return 0

        if args.unpack:
            dest = args.output or Path(args.input_path.stem + "_unpacked")
            count = unpack_mpkg(args.input_path, dest)
            print(f"[OK] Berhasil mengekstrak {count} file ke: {dest}")
            return 0

        output_mpkg = args.output or Path(args.input_path.stem + ".mpkg")

        if args.input_path.is_file() and args.input_path.suffix.lower() == ".zip":
            with tempfile.TemporaryDirectory(prefix="mpkg_stage_") as tmp_dir:
                tmp_path = Path(tmp_dir)
                with zipfile.ZipFile(args.input_path, "r") as zf:
                    zf.extractall(tmp_path)
                count = pack_directory(tmp_path, output_mpkg)
        else:
            count = pack_directory(args.input_path, output_mpkg)

        size_kb = output_mpkg.stat().st_size / 1024.0
        print(f"[OK] Berhasil mengemas {count} file ke {output_mpkg} ({size_kb:.1f} KB)")
        return 0

    except Exception as exc:
        print(f"[ERROR] {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
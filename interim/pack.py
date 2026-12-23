#!/usr/bin/env python3
"""Packs interim/world into interim/atlas-latest.zip — the package the project page takes."""
import os, zipfile

HERE = os.path.dirname(os.path.abspath(__file__))
WORLD = os.path.join(HERE, "world")
OUT = os.path.join(HERE, "atlas-latest.zip")

def main():
    files = ["world.yaml"]
    sroot = os.path.join(WORLD, "scenarios")
    for sid in sorted(os.listdir(sroot)):
        for n in ("scenario.yaml", "sealed.yaml", "rubric.yaml"):
            files.append(f"scenarios/{sid}/{n}")
    with zipfile.ZipFile(OUT, "w", zipfile.ZIP_DEFLATED) as z:
        for rel in files:
            z.write(os.path.join(WORLD, rel), rel)
    print("wrote", OUT, f"({len(files)} files)")

if __name__ == "__main__":
    main()

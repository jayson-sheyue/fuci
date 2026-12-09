#!/usr/bin/env python3
"""Encode two captured application states as a README keyframe demo."""
import sys
from PIL import Image

images = [Image.open(path).convert('RGBA') for path in sys.argv[1:3]]
size = (max(image.width for image in images), max(image.height for image in images))
frames = []
for image in images:
    canvas = Image.new('RGB', size, '#eef2f8')
    canvas.paste(image, (0, 0), image)
    frames.append(canvas.quantize(colors=128))
frames[0].save(sys.argv[3], save_all=True, append_images=frames[1:], duration=[1800, 2400], loop=0, disposal=2)

"""Verify one trusted shape plan against its actual QGIS export."""
import hashlib
import math
from qgis.PyQt.QtGui import QColor, QPainter, QFont, QImage
from qgis.PyQt.QtCore import QRect, Qt


def check(source, dest, digest, layer, view, image):
    assert hashlib.sha256(source.read_bytes()).hexdigest() == digest
    extent = view.extent()
    sx = image.width() / extent.width()
    sy = image.height() / extent.height()
    labels = []
    count = 0
    for f in layer.getFeatures():
        x, y, radius = float(f['x']), float(f['y']), float(f['radius'])
        points = list(f.geometry().vertices())
        assert len(points) == (97 if radius else 1)
        for i, p in enumerate(points):
            angle = i * math.pi / 48
            assert math.isclose(p.x(), x + radius * math.cos(angle), abs_tol=1e-7)
            assert math.isclose(p.y(), y + radius * math.sin(angle), abs_tol=1e-7)
        cx = round((x - extent.xMinimum()) * sx)
        cy = round((extent.yMaximum() - y) * sy)
        assert 0 <= cx < image.width() and 0 <= cy < image.height()
        for dx, dy in [(0, 0), (1, 0), (-1, 0), (0, 1), (0, -1)]:
            p = image.pixelColor(cx + round(dx * radius * sx * .8), cy + round(dy * radius * sy * .8))
            assert p.blue() - p.red() > 60, 'shape outside visible map'
        if f['label']:
            labels.append((QRect(cx - 40, cy - 13, 80, 26), f'R={radius:.2f}°'))
        count += 1
    if labels:
        painter = QPainter(image)
        try:
            font = QFont('Arial')
            font.setPixelSize(15)
            painter.setFont(font)
            painter.setPen(QColor('#16253b'))
            for rect, text in labels:
                assert image.rect().contains(rect) and painter.fontMetrics().horizontalAdvance(text) <= rect.width()
                painter.fillRect(rect, QColor('white'))
                painter.drawText(rect, Qt.AlignmentFlag.AlignCenter, text)
        finally:
            painter.end()
        assert image.save(str(dest))
        saved = QImage(str(dest))
        for rect, text in labels:
            assert saved.copy(rect) == image.copy(rect)
            assert sum(saved.pixelColor(i, j).lightness() < 110 for i in range(rect.left(), rect.right()) for j in range(rect.top(), rect.bottom())) > 30
    print('verified shapes', digest, count, len(labels))

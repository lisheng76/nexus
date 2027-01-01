"""Verify one trusted shape plan against its actual QGIS export."""
import hashlib
import json
import math
from qgis.PyQt.QtGui import QColor, QPainter, QFont, QImage
from qgis.PyQt.QtCore import QRect, Qt


def vertices(source, dest, digest, layer, view, image):
    from qgis.PyQt.QtGui import QPen
    expected = [p for f in json.loads(source.read_bytes())['features'] for p in f['geometry']['coordinates']]
    points = [(p.x(), p.y()) for f in layer.getFeatures() for p in f.geometry().vertices()]
    assert layer.crs().authid() == 'EPSG:4326' and 2 <= len(points) == len(expected) <= 16
    box = view.extent()
    marks = []
    for (x, y), raw in zip(points, expected):
        assert [x, y] == raw
        cx = round((x-box.xMinimum())*image.width()/box.width())
        cy = round((box.yMaximum()-y)*image.height()/box.height())
        assert image.rect().contains(QRect(cx-6, cy-6, 13, 13))
        assert any(image.pixelColor(i,j).blue()-image.pixelColor(i,j).red()>50 for i in range(cx-4,cx+5) for j in range(cy-4,cy+5))
        marks.append((cx, cy, f'{x:.6f}, {y:.6f}'))
    painter = QPainter(image)
    labels = []
    try:
        font = QFont('Arial'); font.setPixelSize(16); painter.setFont(font)
        painter.setRenderHint(QPainter.RenderHint.Antialiasing)
        blocked = [QRect(x-9,y-9,19,19) for x,y,_ in marks]
        for x,y,text in marks:
            w = painter.fontMetrics().horizontalAdvance(text)+16
            candidates = [QRect(x+dx,y+dy,w,30) for dy in (-46,16,-80,50) for dx in (-w//2,10,-w-10)]
            def clear(r):
                return image.rect().contains(r) and not any(r.intersects(b) for b in blocked) and all(
                    image.pixelColor(i,j).lightness()>235 for i in range(r.left(),r.right(),2) for j in range(r.top(),r.bottom(),2))
            rect = next((r for r in candidates if clear(r)),None)
            assert rect is not None, 'overlapping labels'
            blocked.append(rect.adjusted(-4,-4,4,4));labels.append(rect)
            painter.setPen(QPen(QColor('#536981'),2));painter.drawLine(x,y,max(rect.left(),min(x,rect.right())),rect.center().y())
            painter.setBrush(QColor('#f4f8ff'));painter.drawRoundedRect(rect,5,5)
            painter.setPen(QColor('#132d49'));painter.drawText(rect,Qt.AlignmentFlag.AlignCenter,text)
            painter.setPen(QPen(QColor('white'),2));painter.setBrush(QColor('#ce4927'));painter.drawEllipse(x-6,y-6,12,12)
    finally:
        painter.end()
    assert image.save(str(dest))
    saved = QImage(str(dest))
    for (x,y,_),r in zip(marks,labels):
        assert saved.pixelColor(x,y).name() == '#ce4927' and saved.copy(r) == image.copy(r)
        assert sum(saved.pixelColor(i,j).lightness()<95 for i in range(r.left()+4,r.right()-4) for j in range(r.top()+3,r.bottom()-3))>100
    print('verified vertices',digest,len(marks))


def check(source, dest, digest, layer, view, image):
    assert hashlib.sha256(source.read_bytes()).hexdigest() == digest
    if int(layer.geometryType()) == 1:
        return vertices(source, dest, digest, layer, view, image)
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

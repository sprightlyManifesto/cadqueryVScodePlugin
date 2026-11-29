"""CadQuery Viewer demo - open this file and press Run (Ctrl+Alt+Enter)."""
import cadquery as cq

thickness = 4
plate = (
    cq.Workplane("XY")
    .box(60, 40, thickness)
    .faces(">Z").workplane()
    .rect(44, 24, forConstruction=True).vertices()
    .cboreHole(4.5, 8, 2)
    .edges("|Z").fillet(4)
)

upright = (
    cq.Workplane("XY")
    .box(60, thickness, 40)
    .translate((0, 20 - thickness / 2, 20 - thickness / 2))
    .faces(">Y").workplane(centerOption="CenterOfBoundBox")
    .hole(12)
)

bracket = plate.union(upright)

# Intermediate objects (plate, upright) are listed but hidden; tick them in the viewer.
bolt = cq.Workplane("XY").polygon(6, 9).extrude(3).faces(">Z").workplane().circle(2.2).extrude(12)

assy = cq.Assembly(name="bracket_assy")
assy.add(bracket, name="bracket", color=cq.Color("steelblue"))
for i, (x, y) in enumerate([(-22, -12), (22, -12), (-22, 12), (22, 12)]):
    assy.add(bolt, name=f"bolt{i}", loc=cq.Location((x, y, -thickness / 2 - 3)), color=cq.Color("gold"))

show_object(assy, name="bracket assembly")
show_object(bracket.faces(">Y"), name="mounting face", options={"color": "red", "alpha": 0.6})

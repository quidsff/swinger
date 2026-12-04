import pathlib
d = pathlib.Path(__file__).parent / 'src'
s = (d/'shell.html').read_text()
s = s.replace('/*STYLE*/', (d/'style.css').read_text()).replace('/*CORE*/', (d/'core.js').read_text()).replace('/*APP*/', (d/'app.js').read_text())
(pathlib.Path(__file__).parent/'index.html').write_text(s)
print(len(s))

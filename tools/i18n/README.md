# 다국어 사전 (한국어 → English / 日本語)

- 화면 번역은 `js/shared/i18n.js` 가 실행 중에 한다(모든 HTML `<head>` 에 포함).
- 사전 `js/shared/i18n-dict.js` 는 이 폴더에서 만든다.

새 문구를 추가했으면:
1. `python3 tools/i18n/extract.py tools/i18n/pieces.json` — 화면 문구 다시 뽑기
2. 새로 생긴 번호(정렬 순)를 t1/t2/t3.py 에 번역 추가 (번호가 바뀌므로 build.py 의 missing 목록 확인)
3. `python3 tools/i18n/build.py js/shared/i18n-dict.js`

`{0}` 은 숫자·이름 자리. 사전에 없는 글은 한국어 그대로 보인다.

[English](README.md) | **绠€浣撲腑鏂?*

# dsh-owui-chat2api

鎶?[Open WebUI](https://github.com/open-webui/open-webui) 閲岀殑妯″瀷鎺ヨ繘
[DSH](https://github.com/anywhere-labs/dsh-desktop)锛圖SH Desktop 鎴栧師鐗?web
鐣岄潰鍧囧彲锛夛細涓€涓妸 Open WebUI 鍙樻垚鏍囧噯 OpenAI 鍏煎 `/v1` API 鐨勬湰鍦板弽鍚戜唬鐞嗭紝
澶栧姞涓€涓唴缃湪 DSH 閲岀殑鐢ㄩ噺闈㈡澘銆?

瀹冨唴缃簡 [chat2api](https://github.com/Sozbo-Tang/openwebui-chat2api)锛屼互鏈湴
鍙嶅悜浠ｇ悊鐨勬柟寮忚繍琛岋紝骞跺湪 DSH 鐨勯〉闈㈤噷娉ㄥ叆涓€涓帶鍒堕潰鏉匡細

```
DeepSeek Harness锛堟垨浠讳綍 OpenAI 鍏煎瀹㈡埛绔級
        鈹?      鏍囧噯 /v1 鎺ュ彛 鈫?http://127.0.0.1:8000
        鈻?
   dsh-owui-chat2api   锛堟湰鍦板弽鍚戜唬鐞嗭紝鑷甫鐧诲綍鍑嵁锛?
        鈻?
   浣犵殑 Open WebUI     锛堟祻瑙堝櫒鐧诲綍涓€娆★紝涔嬪悗鑷姩澶嶇敤锛?
```

<p align="center">
  <img width="710" height="565" alt="DSH 閲岀殑 dsh-owui-chat2api 鎺у埗闈㈡澘锛氱姸鎬併€侀厤缃€佺敤閲忕湅鏉夸笌杩涚▼鏃ュ織" src="https://github.com/user-attachments/assets/4c59820b-e82a-45bc-9979-b202bed6d3cd" />
</p>

## 鍔熻兘 鉁?

- 鈻讹笍 浠庨潰鏉垮惎鍔?/ 鍋滄浠ｇ悊
- 馃┖ 鐜妫€鏌ワ細Python 鏄惁鍙敤銆佷緷璧栨槸鍚﹁濂斤紱缂轰緷璧栨椂璇婃柇鍗＄墖涓婄洿鎺ョ粰
  **涓€閿畨瑁呬緷璧?*鎸夐挳锛屼笉鐢ㄥ紑缁堢
- 鈿欙笍 閰嶇疆 Open WebUI 鍦板潃銆佷富鏈恒€佺鍙?
- 馃搳 鐢ㄩ噺闈㈡澘锛氫粖澶?/ 鏄ㄥぉ / 鏈湀 / 绱锛屾寜妯″瀷鎺掕锛屽僵鑹蹭唤棰濇潯锛涢檮鎵嬪姩
  **浠锋牸琛?*锛堟瘡鐧句竾 tokens銆佺紦瀛樺崟鐙浠凤級锛屾妸缁熻鍙樻垚鎴愭湰浼扮畻
- 鈿?璇氬疄鐨勭紦瀛樼粺璁★細鍚庣涓婃姤浜嗙紦瀛?tokens 灏辨樉绀哄懡涓巼鍗＄墖锛屾病涓婃姤灏辨槑璇达紱
  浼扮畻璋冪敤涓庡け璐ヨ皟鐢ㄤ篃浼氬崟鐙爣鍑?
- 馃獰 涓€濂楀紩鎿庯紝瑁呭湪鍝氨鎸傚湪鍝細DSH Desktop 閲屾帶鍒跺彴鏄彸渚ф爮鐨勫仠闈犳爣绛鹃〉锛?
  鍋滃湪浼氳瘽鏃佽竟锛泈eb 鐣岄潰鏄彸涓婅鐨勬偓娴?**OWUI** 鍦嗘爣锛堟闈㈠３鐗规剰涓嶆寕 pill锛?
  鍏嶅緱鎸′綇鑱婂ぉ锛?
- 馃 涓€閿悓姝ユā鍨嬩笌鎺ㄧ悊绛夌骇锛堣[鎺ㄧ悊绛夌骇](#鎺ㄧ悊绛夌骇-)锛夆€斺€斾細涓€骞剁Щ闄や綘鍦?
  Open WebUI 涓垹鎺夌殑妯″瀷锛屽垪琛ㄨ窡闅忓悗绔€屼笉鏄彧澧炰笉鍑?
- 馃摐 杩涚▼鏃ュ織锛氶敊璇珮浜€佽窡闅忔渶鏂般€佷竴閿鍒?
- 馃帹 鍒嗗尯閰嶈壊 + 鍐呰仈 Tabler 鍥炬爣锛岃窡闅?DSH 娣辨祬涓婚锛岄浂澶栭儴璇锋眰

## 瀹夎 馃摝

鍥涚鏂瑰紡浠婚€夛細**A** 鍦?DSH 鐣岄潰閲岀偣涓や笅锛堟帹鑽愶級銆?*B** 涓€鏉″懡浠ゃ€?
**C** 涓嶉渶瑕?git銆?*D** 鐩存帴璁?DSH 甯綘瑁呫€?

### 馃柋锔?鏂瑰紡 A 鈥斺€?鍦?DSH 鎻掍欢椤甸潰閲岃锛堟帹鑽愶級

DSH Desktop 鑷甫鎻掍欢绠＄悊鍣細鎵撳紑鍙充晶鏍忕殑**鎻掍欢**椤甸潰锛堟垨鍙充笂瑙掔殑**娣诲姞鎻掍欢**
鈥?鈥濇寜閽級锛屾妸杩欎釜 URL 绮樿繘鍘伙細

```text
https://github.com/Wecury/dsh-owui-chat2api#v0.10.3
```

纭鍚?DSH 浼氭媺鍙栨彃浠躲€佸啓杩涗綘鐨?profile 骞舵彁绀哄惎鐢ㄣ€俙#v0.10.3` 閿佸畾
Release tag鈥斺€斿幓鎺夊氨璺熻釜 `main`锛屼篃鍙互鎹㈡垚浣犳兂瑕佺殑鐗堟湰銆傚畠鍜屾柟寮?B 璧扮殑鏄悓涓€濂?
`dsh plugin add`锛屽彧鏄笉鐢ㄥ紑缁堢锛涙湰鏈轰粛闇€鏈?`git`銆?

瑁呭畬閲嶅惎 DSH锛岀劧鍚庡埌闈㈡澘閲岀偣涓€涓嬭 python 渚濊禆锛堣
[渚濊禆](#渚濊禆-)锛夈€?

### 鈿?鏂瑰紡 B 鈥斺€?涓€鏉″懡浠?

`dsh` CLI 鑷甫鎻掍欢绠＄悊鍣紝涓€鏉″懡浠ゅ畬鎴愬畨瑁?**鍜?* profile 娉ㄥ唽
锛堜緷璧栧０鏄?+ bundles 鑷姩鍐欏叆锛屼笉鐢ㄦ墜鏀?package.json锛夈€傛寜浣犵殑鐜閫?
profile锛欴SH Desktop 鐢?`desktop`锛屽師鐗?web 鐣岄潰鐢?`web`锛?

```powershell
dsh plugin --profile desktop add github:Wecury/dsh-owui-chat2api#v0.10.3
dsh plugin --profile web add github:Wecury/dsh-owui-chat2api#v0.10.3
```

- `#v0.10.3` 閿佸畾 Release tag锛屾崲鎴愪綘鎯宠鐨勭増鏈紙涓嶅啓鍒欒窡韪?`main` 鍒嗘敮锛夈€?
  `https://github.com/...#v0.10.3` 杩欑鍐欐硶鍦ㄨ繖閲屽悓鏍峰彲鐢ㄣ€?
- 闇€瑕佹湰鏈烘湁 `git`锛坧npm 璧?git 鎷夊彇锛夛紱缃戠粶闇€瑕佷唬鐞嗘椂鍏堣
  `http_proxy` / `https_proxy` 鍐嶆墽琛屻€?
- Windows 涓嬫姤 `[ERR_PNPM_EPERM] ... rename ..._tmp_...`锛熶箣鍓嶆墜鍔ㄨ杩?
  锛堟柟寮?C锛夌暀涓嬬殑 junction 鎸¤矾浜嗏€斺€?*鍙垹閾炬帴鏈韩**鍐嶉噸璇曪細

  ```powershell
  cmd /c rmdir "%USERPROFILE%\.dsh\profiles\<desktop|web>\node_modules\dsh-owui-chat2api"
  ```

  锛堝 junction 鐢?`rmdir` 鍙垹閾炬帴銆佷笉鍔ㄧ洰鏍囨枃浠跺す銆傦級
- 瑁呭畬閲嶅惎 DSH 鍗冲彲銆備互鍚庡崌绾э紙`--profile` 涓庡畨瑁呮椂涓€鑷达級锛?
  `dsh plugin --profile <desktop|web> update dsh-owui-chat2api`銆?

### 馃摝 鏂瑰紡 C 鈥斺€?浠?Release 鐨?tgz 鎵嬪姩瑁咃紙鏃犻渶 git锛?

1. 鍒?[Releases](https://github.com/Wecury/dsh-owui-chat2api/releases) 鈫?
   **Assets** 涓嬭浇 `dsh-owui-chat2api-<鐗堟湰>.tgz`銆?
2. 瑙ｅ帇鍒版彃浠剁洰褰曘€倀gz 瑙ｅ嚭鏉ユ槸涓€涓?`package/` 鏂囦欢澶癸紝鎶婂畠鏀瑰悕鎸繃鍘?
   锛圵indows 10+ 鑷甫 `tar` 鍛戒护锛夛細

   ```powershell
   tar -xzf dsh-owui-chat2api-0.10.3.tgz
   Move-Item package "$env:USERPROFILE\.dsh\plugins\dsh-owui-chat2api-0.10.3"
   ```

   鍦ㄦ棫鐨勬墜鍔ㄥ畨瑁呬笂鍗囩骇锛熻嫢
   `%USERPROFILE%\.dsh\profiles\<desktop|web>\node_modules\dsh-owui-chat2api`
   宸插瓨鍦紙鏃?junction锛夛紝鍏堢敤 `cmd /c rmdir "<璇ヨ矾寰?"` 鍒犳帀閾炬帴锛岃鏂扮殑
   `link:` 渚濊禆瑙ｆ瀽鍒版柊鐩綍锛岃€屼笉鏄寚鍚戞畫鐣欑殑鏃х洰鏍囥€?

3. 浜ょ粰鎻掍欢绠＄悊鍣ㄦ敞鍐岃繖涓洰褰曗€斺€攑rofile 鐨?`package.json`锛坄link:` 渚濊禆 +
   `dsh.profile.bundles`锛夌敱瀹冭嚜宸卞啓锛屼笉鐢ㄤ綘鎵嬫敼锛圖SH Desktop 鐢?`desktop`锛?
   鍘熺増 web 鐣岄潰鐢?`web`锛夛細

   ```powershell
   dsh plugin --profile desktop add link:%USERPROFILE%\.dsh\plugins\dsh-owui-chat2api-0.10.3
   ```

   鐗堟湰鍙枫€佹枃浠跺す鍚嶆崲鎴愪綘瀹為檯涓嬭浇鐨勭増鏈嵆鍙€傛墜鏀?profile 鐨?`package.json`
   涔熻兘鐢紝浣嗛偅涓枃浠剁幇鍦ㄥ綊鎻掍欢绠＄悊鍣細瀹冧細鍦ㄤ笅涓€娆″畨瑁?鍗歌浇鏃舵寜鑷繁鐨勮褰?
   reconcile锛屾妸涓嶆槸瀹冨啓鐨勮鍥炴粴鎺夛紙鏇剧粡鍥犳鎶婂彟涓€涓彃浠堕檷鍥炴棫鐗堟湰 pin锛夈€?

### 馃 鏂瑰紡 D 鈥斺€?鐩存帴鍠婁綘鐨?DSH 瑁?

鎶婁笅闈㈣繖娈靛彂缁欎綘鐨?DSH 鍔╂墜锛屽墿涓嬬殑瀹冩潵鍋氾細

```text
璇峰府鎴戝畨瑁?DSH 鎻掍欢 dsh-owui-chat2api锛圙itHub 浠撳簱 Wecury/dsh-owui-chat2api锛夈€?

姝ラ锛?
1. 鎵ц锛歞sh plugin --profile desktop add github:Wecury/dsh-owui-chat2api#v0.10.3
   锛堢敤鍘熺増 web 鐣岄潰灏辨妸 --profile desktop 鎹㈡垚 --profile web銆傞渶瑕佹湰鏈烘湁 git銆?
    涔熷彲浠ュ湪 DSH 鐨勬彃浠堕〉闈㈢洿鎺ョ敤 URL 瀹夎锛?
    https://github.com/Wecury/dsh-owui-chat2api#v0.10.3
    濡傛灉閮戒笉琛岋紝鏀圭敤鎵嬪姩鏂瑰紡锛氫粠浠撳簱 Releases 鐨?Assets 涓嬭浇
    dsh-owui-chat2api-<鐗堟湰>.tgz锛岃В鍘嬪緱鍒?package/ 鏂囦欢澶癸紝绉诲姩骞舵敼鍚嶄负
    %USERPROFILE%\.dsh\plugins\dsh-owui-chat2api-<鐗堟湰>锛涚劧鍚庡湪
    %USERPROFILE%\.dsh\profiles\<desktop|web>\package.json 鐨?dependencies 閲屽姞
    "dsh-owui-chat2api": "link:<璇ョ洰褰曠殑缁濆璺緞>",骞舵妸 "dsh-owui-chat2api"
    鍔犺繘 dsh.profile.bundles 鏁扮粍锛?
2. 閲嶅惎 DSH銆?
3. 鎵撳紑闈㈡澘鐨?Configuration 鍖猴紝鐐?涓€閿畨瑁呬緷璧?瑁呭ソ python 渚濊禆銆?
4. 楠岃瘉锛氬彸渚ф爮鍑虹幇 OWUI Console 鏍囩锛涚偣寮€闈㈡澘锛孲tatus 鍖鸿兘鏄剧ず鐘舵€佸嵆鎴愬姛銆?
```

## 渚濊禆 馃悕

浠ｇ悊鏄?python 鍐欑殑锛岄渶瑕?`requests` 鍜?`playwright`锛堜互鍙?playwright 鐢ㄧ殑
chromium锛夈€傝繖涓€姝?*涓嶇敤寮€缁堢**锛岄潰鏉夸細鍋氾細

1. 鎵撳紑闈㈡澘 鈫?**Configuration** 鍖?鈫?璇婃柇鍗＄墖銆傚鏋滄壘鍒颁簡 Python 浣嗙己鍖咃紝
   鍗＄墖涓婁細鍑虹幇**涓€閿畨瑁呬緷璧?*鎸夐挳銆?
2. 鐐瑰畠銆傚畠浼氫緷娆℃墽琛?`pip install requests playwright` 鍜?
   `playwright install chromium`锛屽苟鎶?pip 鐨勮緭鍑哄疄鏃舵墦杩涜繘绋嬫棩蹇椻€斺€斾笅杞芥參涔熻兘
   鐪嬭杩涘害锛岃€屼笉鏄竴涓崱浣忕殑鎸夐挳銆傜郴缁熺骇 Python 浼氳嚜鍔ㄥ姞 `--user`锛泇env 閲岃繖涓?
   鍙傛暟浼氳鎷掔粷锛屾墍浠ヤ細鑷姩璺宠繃銆?
3. 瑁呭畬鍗＄墖鍙樻垚 **Ready**銆傚凡缁忓湪璺戠殑浠ｇ悊浠嶇劧鐢ㄦ棫瑙ｉ噴鍣紝閲嶅惎瀹冩墠浼氱敤涓婃柊瑁?
   鐨勫寘銆?

濡傛灉杩?Python 閮芥病鏈夛紝璇峰厛浠?[python.org](https://www.python.org/downloads/)
瑁呬竴涓紙瀹夎鍖呰嚜甯?pip锛夛紱闈㈡澘娌℃硶鏇夸綘瑁呰В閲婂櫒銆?

## 蹇€熷紑濮?馃殌

1. 閲嶅惎 DSH锛堜换涓€鏂瑰紡瑁呭畬鍚庯級锛欴SH Desktop 閲屾帶鍒跺彴鏄彸渚ф爮鐨?
   **OWUI Console** 鏍囩锛泈eb 鐣岄潰鏄彸涓婅鐨?**OWUI** 鍦嗘爣銆?
2. 鎵撳紑闈㈡澘锛屾妸 **Open WebUI 鍦板潃**鏀规垚浣犺嚜宸辩殑锛堥粯璁ゆ槸鍗犱綅绗︼級銆?
3. 鐐?**Start**銆傜涓€娆¤繍琛屼細寮瑰嚭娴忚鍣ㄧ獥鍙ｏ紝鐧诲綍涓€娆′綘鐨?Open WebUI锛?
   涔嬪悗鑷姩澶嶇敤銆?

## 甯歌闂 馃敡

| 鐜拌薄 | 澶勭悊 |
| --- | --- |
| Diagnostics 鏄剧ず **Attention** | 鐐硅瘖鏂崱鐗囦笂鐨?*涓€閿畨瑁呬緷璧?*锛堟垨鑷繁鎵ц `pip install requests playwright` + `playwright install chromium`锛?|
| 鐧诲綍澶辫触 / 鎻愮ず閲嶆柊鐧诲綍 | 闈㈡澘閲岀偣 **Login**锛屽湪寮圭獥閲岀櫥涓€娆″嵆鍙?|
| 妯″瀷涓嶅湪 DSH 妯″瀷鍒楄〃閲?| 閰嶇疆鍖虹偣 **Sync models & reasoning levels**锛岀劧鍚庨噸鍚?DSH |
| 鍦板潃杩樻槸 `your-open-webui.example.com` | 閭ｆ槸鍗犱綅绗︼紝鏀规垚鏈満瀹為檯鍦板潃鍐?Start |
| 鐐逛簡**鍋滄**浣?python 杩樺湪璺戯紙绔彛杩樻湁鍝嶅簲锛?| v0.10.3 宸蹭慨锛氬仠姝㈢幇鍦ㄤ細楠岃瘉杩涚▼鐪熺殑姝讳簡锛屽苟椤烘墜娓呮帀涓婃 DSH 杩愯閬楃暀鐨?python锛涙竻涓嶆帀鏃堕潰鏉夸笉浼氳皫鎶?宸插仠姝?銆傝嫢鐘舵€佹樉绀?**娈嬬暀杩涚▼**锛屾寜涓€娆?**Stop** 鍗冲彲娓呮帀鏃т細璇濈暀涓嬬殑閭ｄ釜 |
| 瀹夎鏃舵姤 `[ERR_PNPM_EPERM] ... rename ..._tmp_...` | 鏃х殑鎵嬪姩瀹夎鐣欎笅鐨?junction 鎸¤矾鈥斺€擿cmd /c rmdir "%USERPROFILE%\.dsh\profiles\<desktop|web>\node_modules\dsh-owui-chat2api"`锛堝彧鍒犻摼鎺ワ級锛岀劧鍚庨噸鏂版墽琛屽畨瑁呭懡浠?|

## 鎺ㄧ悊绛夌骇 馃

鎺ㄧ悊妯″瀷锛堟瘮濡?vLLM 缃戝叧鍚庨潰閭ｇ锛夋敮鎸?`reasoning_effort`锛孌SH 鐨勬ā鍨嬮€夋嫨鍣?
閲屽氨浼氬嚭鐜拌妯″瀷**鐪熸鎺ュ彈**鐨勯偅鍑犳。锛坄off` 琛ㄧず瀹屽叏涓嶅彂杩欎釜鍙傛暟锛夈€?

鏈€鐪佷簨锛氬湪闈㈡澘閰嶇疆鍖虹偣涓€娆?**Sync models & reasoning levels**銆傚畠浼?*閫愪釜妗ｄ綅**
鎺㈡祴姣忎釜鍚庣妯″瀷銆佸彧澹版槑鐪熸琚帴鍙楃殑妗ｄ綅锛屽苟涓斿厛鍐欎竴浠藉浠姐€傝繖涓€鐐瑰緢鍏抽敭锛?
鑳藉惁鎺ュ彈骞朵笉鏄繛缁殑鈥斺€擠eepSeek V4.1 鎺ュ彈 low/high/xhigh/max 鍗存嫆缁?medium锛?
Qwen3.8-27B 鎺ュ彈 xhigh 鍗存嫆缁?high锛屽０鏄庝簡鍚庣涓嶈鐨勬。浣嶏紝涓€閫夊氨 400銆備互鍚?
鍚庣涓婁簡鏂版ā鍨嬪啀鐐逛竴娆″嵆鍙紙宸叉帰娴嬭繃鐨勪細璧扮紦瀛橈級锛屽凡缁忔紓绉荤殑妗ｄ綅浼氳灏卞湴淇銆?
浣犲湪 Open WebUI 閲屽垹鎺夌殑妯″瀷锛屼笅娆″悓姝ヤ細浠?`settings.yaml` 閲岀Щ闄わ紝鍒楄〃璺熼殢鍚庣
鑰屼笉鏄彧澧炰笉鍑忋€?

鎯虫墜鍔ㄥ０鏄庯紝鎴栫嫭绔嬩娇鐢?`chat2api.py`锛岃 [DEVELOPMENT.md](DEVELOPMENT.md)銆?

## 鏁版嵁涓庡畨鍏?馃敀

- 浣犵殑 Open WebUI 鐧诲綍浼氳瘽锛坄.chrome-profile`銆乣token.json`銆佺敤閲忓簱锛?
  鍙繚瀛樺湪鏈満锛屽凡鎺掗櫎鍑?git 鍜屽彂甯冨寘銆?
- 鐢ㄩ噺鏁版嵁搴撱€佷唬鐞嗛厤缃斁鍦?`~/.dsh`锛堟彃浠剁洰褰曚箣澶栵級锛屽崌绾ф彃浠朵笉浼氫涪銆?
- 浠ｇ悊榛樿鍙洃鍚?`127.0.0.1`銆?
- 闈㈡澘鐨勫涓绘帴鍙ｏ紙`/dsh-owui-chat2api/api/*`锛夊彧鎺ュ彈鍚屾簮璇锋眰锛氬叾瀹冪綉椤靛彂鏉ョ殑
  璇锋眰浼氳鎷掔粷锛涙祻瑙堝櫒鍙戣捣鐨勫啓鎿嶄綔杩樺繀椤诲甫涓?`X-Requested-With: dsh-owui` 澶达紝
  璺ㄧ珯璋冪敤鑰呬笉鍙戦妫€灏辨棤娉曚吉閫犮€傛湰鏈虹殑 `curl`銆佽剼鏈笉鍙楀奖鍝嶃€?
- 鑷畾涔?`chat2apiDir` 蹇呴』鍏堝湪闈㈡澘閲岀偣銆岀‘璁ょ洰褰曘€嶏細瀹夸富浼氳褰曡
  `chat2api.py` 鐨?SHA-256锛屼箣鍚庢枃浠朵竴鏃﹀彉鍖栧氨鎷掔粷鍚姩銆傜暀绌猴紙榛樿锛変娇鐢ㄦ彃浠?
  鑷甫鐨勯偅浠姐€?

## 闈㈠悜寮€鍙戣€?馃洜锔?

浠ｇ爜缁撴瀯銆佹牳蹇冪害瀹氥€佸浣曟湰鍦版祴璇曟敼鍔?鈫?[DEVELOPMENT.md](DEVELOPMENT.md)銆?

## 璁稿彲璇?鈿栵笍

- 鎻掍欢鏈綋锛坄chat2api/` 涔嬪锛夛細MIT 鈥?瑙?[LICENSE](LICENSE)銆?
- 鍐呯疆 `chat2api/` 浠ｇ悊锛歁IT 漏 openwebui-chat2api contributors 鈥?瑙?
  [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) 涓?
  [Sozbo-Tang/openwebui-chat2api](https://github.com/Sozbo-Tang/openwebui-chat2api)銆?

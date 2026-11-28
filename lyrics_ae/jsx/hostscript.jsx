// JSON Polyfill for ExtendScript
if (typeof JSON === 'undefined') { JSON = {}; }
if (typeof JSON.parse !== 'function') {
	JSON.parse = function(str) { return eval('(' + str + ')'); };
}
if (typeof JSON.stringify !== 'function') {
	JSON.stringify = function(v) {
		if (v === null) return 'null';
		if (v === undefined) return undefined;
		var t = typeof v;
		if (t === 'boolean') return String(v);
		if (t === 'number') return isFinite(v) ? String(v) : 'null';
		if (t === 'string') {
			return '"' + v.replace(/\\/g, '\\\\')
			              .replace(/"/g, '\\"')
			              .replace(/\n/g, '\\n')
			              .replace(/\r/g, '\\r')
			              .replace(/\t/g, '\\t') + '"';
		}
		if (t === 'object') {
			var parts = [];
			if (v instanceof Array) {
				for (var i = 0; i < v.length; i++) {
					parts.push(JSON.stringify(v[i]) || 'null');
				}
				return '[' + parts.join(',') + ']';
			}
			for (var k in v) {
				if (v.hasOwnProperty(k)) {
					var val = JSON.stringify(v[k]);
					if (val !== undefined) {
						parts.push('"' + k + '":' + val);
					}
				}
			}
			return '{' + parts.join(',') + '}';
		}
		return undefined;
	};
}

// Main Functions

// 秒単位の時間をコンポジションのフレーム境界にスナップする。
// フレーム時刻は「整数フレーム番号 × フレーム長」で求め、小数の桁では丸めない
// (例: 30fps の 2 フレーム目 0.0666… を 0.066667 にするとフレーム時刻よりわずかに後ろになり、
// キーやイン点が 1 フレーム遅れて効く)
function snapToFrame(timeSec, frameDuration) {
	return Math.round(timeSec / frameDuration) * frameDuration;
}

// 時刻が指定値と一致しているとみなす誤差 (浮動小数点誤差程度) と、打ち直しの最大回数
var EXACT_TIME_TOLERANCE = 1e-9;
var EXACT_TIME_MAX_RETRY = 3;

// AE 内部の時刻変換で、キー時刻やイン点を読み戻すと指定時刻からごくわずかにずれていることがある
// (フレーム時刻を指定してもフレームの直後になり、1 フレーム遅れて効く)。
// ずれていればその分だけ逆にずらして設定し直す

// 指定時刻ちょうどにキーを追加して値を入れる
function setKeyAtExactTime(prop, time, value) {
	var request = time;
	var keyIndex = prop.addKey(request);
	for (var n = 0; n < EXACT_TIME_MAX_RETRY; n++) {
		var diff = prop.keyTime(keyIndex) - time;
		if (Math.abs(diff) < EXACT_TIME_TOLERANCE) break;
		prop.removeKey(keyIndex);
		request -= diff;
		keyIndex = prop.addKey(request);
	}
	prop.setValueAtKey(keyIndex, value);
}

// レイヤーのイン点・アウト点などを指定時刻ちょうどに設定する
function setTimeAtExact(time, write, read) {
	var request = time;
	write(request);
	for (var n = 0; n < EXACT_TIME_MAX_RETRY; n++) {
		var diff = read() - time;
		if (Math.abs(diff) < EXACT_TIME_TOLERANCE) break;
		request -= diff;
		write(request);
	}
}

function importLyricsAsLayers(jsonStr) {
	var lyrics;
	try {
		lyrics = JSON.parse(jsonStr);
	} catch (e) {
		return JSON.stringify({ error: e.toString() });
	}

	var comp = app.project.activeItem;
	if (!comp || !(comp instanceof CompItem)) {
		return JSON.stringify({ error: 'アクティブなコンポジションがありません' });
	}

	app.beginUndoGroup('Import Lyrics as Layers');
	try {
		var created = 0;
		for (var i = 0; i < lyrics.length; i++) {
			var block = lyrics[i];
			if (!block.text) continue;

			var layer = comp.layers.addText(block.text);
			layer.name     = block.text;
			var inTime  = snapToFrame(block.startSec, comp.frameDuration);
			var outTime = snapToFrame(block.endSec,   comp.frameDuration);
			layer.inPoint  = inTime;
			layer.outPoint = outTime;
			setTimeAtExact(inTime,  function (t) { layer.inPoint = t; },  function () { return layer.inPoint; });
			setTimeAtExact(outTime, function (t) { layer.outPoint = t; }, function () { return layer.outPoint; });
			created++;
		}

		return JSON.stringify({ count: created });
	} catch (e) {
		return JSON.stringify({ error: e.toString() });
	} finally {
		app.endUndoGroup();
	}
}

function importLyricsAsKeyframes(jsonStr) {
	var lyrics;
	try {
		lyrics = JSON.parse(jsonStr);
	} catch (e) {
		return JSON.stringify({ error: e.toString() });
	}

	if (!lyrics.length) {
		return JSON.stringify({ error: '歌詞データが空です' });
	}

	var comp = app.project.activeItem;
	if (!comp || !(comp instanceof CompItem)) {
		return JSON.stringify({ error: 'アクティブなコンポジションがありません' });
	}

	app.beginUndoGroup('Import Lyrics as Keyframes');
	try {
		var layer = comp.layers.addText('');
		layer.name     = '歌詞';
		layer.inPoint  = 0;
		layer.outPoint = comp.duration;

		var sourceText = layer.property('ADBE Text Properties')
		                      .property('ADBE Text Document');

		var fd = comp.frameDuration;

		// 最初のブロック開始前を空にするため時刻0に空文字KFを打つ
		setKeyAtExactTime(sourceText, 0, new TextDocument(''));

		for (var i = 0; i < lyrics.length; i++) {
			var block = lyrics[i];
			if (!block.text) continue;

			var startSnapped = snapToFrame(block.startSec, fd);
			var endSnapped   = snapToFrame(block.endSec,   fd);

			var docStart = new TextDocument(block.text);
			setKeyAtExactTime(sourceText, startSnapped, docStart);

			// 次ブロックの startSec と同時刻なら空文字KFは省略
			var nextStart = (i + 1 < lyrics.length) ? snapToFrame(lyrics[i + 1].startSec, fd) : null;
			if (nextStart === null || Math.abs(endSnapped - nextStart) > 0.001) {
				var docEnd = new TextDocument('');
				setKeyAtExactTime(sourceText, endSnapped, docEnd);
			}
		}

		return JSON.stringify({ count: lyrics.length });
	} catch (e) {
		return JSON.stringify({ error: e.toString() });
	} finally {
		app.endUndoGroup();
	}
}

#!/usr/bin/env python3
"""Self-contained offline OAP builder for Cluster+ (idrive7-cluster-plus).

Builds installable BMW iDrive 7 MGU packages from apps/<id>/app.json + JS sources
with zero git submodules, zero npm installs, and zero network access:

    python3 scripts/mgu_build.py --stub-sdk cluster_metrics   # local dev/test build
    python3 scripts/mgu_build.py --omit-sdk cluster_metrics   # MGU Store on-unit build

Outputs in dist/:
    <id>@<ver>.tgz   npm-format OAP package (MGU Store & MainApp preinstalled format)
    <id>@<ver>.mgu   standalone install bundle (omitted when MGU_OUT is set)
    <id>/            staged package + installed rhmiData tree (cleaned when MGU_OUT is set)
"""
import argparse
import copy
import gzip
import json
import os
import re
import shutil
import sys
import tarfile
import uuid

SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
DEFAULT_ROOT = os.path.abspath(os.path.join(SCRIPT_DIR, '..'))

# Preserve exact UUID namespace from original Cluster+ releases so in-car upgrades
# keep existing app tiles, bookmarks, permissions, and data/settings.json intact.
NS = uuid.UUID('6b1d3a52-8f0e-4c4b-9a77-0d0c4d4e5f10')

# Must match apps/cluster_metrics/lib/hmi_text.js SLOT_COUNT
DYNAMIC_TEXT_SLOTS = 128

# BMW oap-sdk RHMI text bundle languages (includes North American es_MX & zh_yue_Hans_CN)
LANGS = [
    'ar_AE', 'cs_CZ', 'da_DK', 'de_DE', 'el_GR', 'en_GB', 'en_US', 'es_ES', 'es_MX',
    'fi_FI', 'fr_CA', 'fr_FR', 'he_IL', 'hu_HU', 'id_ID', 'it_IT', 'ja_JP', 'ko_KR',
    'nb_NO', 'nl_NL', 'no_NO', 'pl_PL', 'pt_BR', 'pt_PT', 'ro_RO', 'ru_RU', 'sk_SK',
    'sl_SI', 'sv_SE', 'th_TH', 'tr_TR', 'uk_UA', 'vi_VN', 'zh_CN', 'zh_TW',
    'zh_yue_Hans_CN', 'zh_yue_Hant_HK',
]

# Default mapping from locales/<code>.json stem -> BMW RHMI text file basenames
LOCALE_RHMI_FILES = {
    'es': ['es_ES', 'es_MX'],
    'zh-CN': ['zh_CN', 'zh_yue_Hans_CN'],
    'zh-TW': ['zh_TW', 'zh_yue_Hant_HK'],
    'de': ['de_DE'],
    'fr': ['fr_FR', 'fr_CA'],
    'it': ['it_IT'],
    'ja': ['ja_JP'],
    'ko': ['ko_KR'],
    'nl': ['nl_NL'],
    'pl': ['pl_PL'],
    'pt': ['pt_PT', 'pt_BR'],
    'ru': ['ru_RU'],
}

NATIVE = [
    'certmgr', 'codings', 'ecu', 'nare_logging', 'necemapaths', 'personalization',
    'smrf-native-cpp', 'someip', 'wscpp-client',
]

CLOCK_IFACE, CLOCK_FIELD = 'de.bmw.infotainment.KombiIF', 'statusShowTimeDate'
TASU_IFACE = 'com.harman.infotainment.systemfunctions.tasu.tasu.InternalTasu'
COND_IFACE, COND_FIELDS = 'de.bmw.infrastructure.VehicleCondition', ('VehicleCondition', 'vehicleConditionNoCrc')

PLATFORM_PROXIES = {
    'de.bmw.infotainment.hmi.entrypoint.EntryPoint': '*',
    'de.bmw.infotainment.hmi.entrypoint.EntryPointManager': '*',
    'de.bmw.infotainment.hmi.remote.RemoteHmi': '*',
    'de.bmw.infotainment.hmi.remote.RemoteHmiApplication': '*',
    'de.bmw.infotainment.hmi.resourcemanagement.ResourceBundle': '*',
    'de.bmw.infotainment.hmi.resourcemanagement.ResourceManager': '*',
    'de.bmw.infotainment.hmi.resourcemanagement.StringBundle': '*',
    'de.bmw.infotainment.hmi.usecasemanagement.UseCaseInstance': '*',
    'de.bmw.infotainment.hmi.usecasemanagement.UseCaseProvider': '*',
    'de.bmw.infotainment.hmi.usecasemanagement.UseCaseRegistry': {
        'attributes': {'useCaseIds': 'r'}, 'broadcasts': ['registryUpdate'], 'instances': '*', 'methods': ['getProvider'],
    },
    'de.bmw.infotainment.lifecycle.lifecycle.Lifecycle': {
        'attributes': {'powerStateDetailed': 'rs'}, 'instances': 'Front',
    },
    'de.bmw.infotainment.personalization.SessionManager': '*',
    'de.bmw.infotainment.personalization.UserAccount': {
        'attributes': {'firstName': 'rs', 'gcid': 'rs', 'id': 'r', 'name': 'rs', 'type': 'r'},
        'broadcasts': ['requestUpdateConnectedDriveCredentials'], 'instances': '*',
    },
    'de.bmw.infotainment.dataprivacy.privacysettings.PrivacySettings': {
        'attributes': {'allSettings': 'rs'}, 'instances': '1',
        'methods': ['addOrUpdateSetting', 'setDynamicAvailable', 'setDynamicEnable'],
    },
    'de.bmw.infotainment.telematic.oap.AppBookmarks': {
        'instances': ['${userId}'], 'methods': ['registerBookmark'],
    },
    'de.bmw.infotainment.telematic.oap.PrivateEntryPoint': {
        'instances': ['${userId}'],
        'methods': ['registerEntryPoint', 'unregisterEntryPoint', 'setSelected', 'setAvailability'],
    },
    'de.bmw.infotainment.telematic.oap.WakeUpOnDemand': {
        'instances': ['${userId}'], 'methods': ['registerParticipant', 'unregisterParticipant'],
    },
    'de.bmw.infotainment.telematic.oap.WodControl': {
        'instances': '${userId}', 'methods': ['offerService', 'stopOfferingService'],
    },
    'de.bmw.infotainment.telematic.oapcontroller.OAPController': '*',
    # Platform interfaces required by newer donor oap-sdk bundles
    'de.bmw.infotainment.hmi.entrypoint2.EntryPoint2': '*',
    'de.bmw.infotainment.hmi.entrypoint2.EntryPointManager2': '*',
    'de.bmw.infotainment.hmi.remote2.RemoteHmi2': '*',
    'de.bmw.infotainment.hmi.remote2.RemoteHmiApplication2': '*',
    'de.bmw.infotainment.hmi.resourcemanagement2.ResourceManager2': '*',
    'de.bmw.infotainment.hmi.resourcemanagement2.ResourceBundle2': '*',
    'de.bmw.infotainment.hmi.resourcemanagement2.StringBundle2': '*',
    'de.bmw.infotainment.hmi.usecasemanagement.UseCaseContext': '*',
    'de.bmw.infotainment.telematic.oap.PrivateEntryPoint2': {
        'instances': ['${userId}'], 'methods': ['genericMethod'],
    },
    'de.bmw.infotainment.telematic.provisioning.Provisioning': {
        'broadcasts': ['provisioningDataJSON'], 'instances': '1',
        'methods': ['getValueJSON', 'setFilterForProvisioningData'],
    },
    'de.bmw.infotainment.vehicle.Vehicle': {
        'attributes': {'statusNewCurrentUnitsStatusExt': 'rs'}, 'instances': '1',
    },
    'de.bmw.infrastructure.EnvironmentalInformation': {
        'attributes': {'UnitBN2020': 'rs'}, 'instances': '1',
    },
    'org.genivi.nodestatemanager.Consumer': {
        'broadcasts': ['ShutdownEvents', 'SessionStateChanged'], 'instances': 'NSMConsumer',
        'methods': ['LifecycleRequestComplete', 'RegisterShutdownClient', 'UnRegisterShutdownClient'],
    },
}

PLATFORM_SERVICES = {
    'de.bmw.infotainment.telematic.oap.AppStatus': {'instances': ['${userId}']},
    'de.bmw.infotainment.telematic.oap.TriggersControl': {'instances': ['${userId}']},
}

# Property IDs: Enabled=1 Visible=2 Focusable=3 ParentState=9
WIDGETS = {
    'graphic': ('label', 'LT_Label_1Graphic_Scalable', {2: 1, 3: 0}),
    'barbutton': ('button', 'LT_Button_1Row_Laptimer', {3: 3}),
    'header': ('label', 'LT_Label_Header_1Row', {2: 1, 3: 0}),
    'text': ('label', 'LT_Label_1Row', {2: 1, 3: 0}),
    'text3': ('label', 'LT_Label_3Row_1TextDyn', {2: 1, 3: 0}),
    'button': ('button', 'LT_Button_1Row', {2: 1, 3: 2}),
    'iconbutton': ('button', 'LT_Button_1Row_1IconLeft', {2: 1, 3: 2}),
    'twocol': ('button', 'LT_Button_1Row_2Col7030_2Text', {2: 1, 3: 2}),
    'tworow': ('button', 'LT_Button_2Row_2Text', {2: 1, 3: 2}),
    'checkbox': ('checkBox', 'LT_CheckBox_1Row', {2: 1, 3: 2}),
    'scroll': ('label', 'LT_ScrollLabel_UnlimitedRow_TextDyn', {2: 1, 3: 1}),
    'laptimer': ('label', 'LT_Label_Laptimer', {3: 0}),
    'slider': ('slider', 'LT_Slider_LeftJustified_Fill_Steps', {2: 1, 3: 3}),
}


def u(app_id, what):
    return str(uuid.uuid5(NS, app_id + ':' + what))


class Ids:
    def __init__(self):
        self.n = 0

    def __call__(self):
        self.n += 1
        return self.n


def sid(app_id, key):
    return 'SID_' + re.sub(r'[^A-Z0-9]+', '_', (app_id + '_' + key).upper()).strip('_')


def setting_options(s):
    if s['type'] == 'choice':
        values = [o[0] for o in s['options']]
        labels = [o[1] for o in s['options']]
    else:
        steps = s.get('steps') or []
        unit = (' ' + s['unit']) if s.get('unit') else ''
        named = s.get('labels') or {}
        alts = list((s.get('units') or {}).values()) if s.get('unitBy') else []

        def fmt(v):
            if alts and isinstance(v, (int, float)):
                parts = [('%g' % v) + unit]
                for alt in alts:
                    parts.append('%d %s' % (int(v * alt.get('mul', 1) + alt.get('add', 0) + 0.5), alt['unit']))
                return ' / '.join(parts)
            return ('%g' % v) + unit

        values = list(steps)
        labels = [named.get('%g' % v, fmt(v)) for v in steps]
    if s.get('markDefault'):
        labels = [lb + ' (default)' if v == s.get('default') else lb for v, lb in zip(values, labels)]
    return values, labels


def build_ui(spec):
    """Generate iDrive 7 (application.xml, uiDescription.json, en_strings, state_ids)."""
    app_id = spec['id']
    nid = Ids()
    strings = {sid(app_id, 'TITLE'): spec['title']}
    xml = ['<?xml version="1.0" encoding="UTF-8"?>', '<application>']
    ui = {'schemaVersion': '1.3.0', 'containers': {}}
    screens = list(spec.get('screens', []))
    if spec.get('settings') and not any(bool(sc.get('settings')) for sc in screens):
        screens.append({'name': 'SETTINGS', 'kind': 'settings', 'title': 'Settings'})
    state_ids = {scr['name']: None for scr in screens}
    main_id = None

    def comp(kind, name, rows=None, extra_props=None, cells=None):
        ctype, widget, props = WIDGETS[kind]
        cid = nid()
        p = dict(props)
        if extra_props:
            for ek, ev in extra_props.items():
                p[int(ek) if str(ek).isdigit() else ek] = ev
        x = ['            <component id="%d" type="%s"%s>' % (cid, ctype, (' widget="%s"' % widget) if widget else '')]
        for k, v in p.items():
            x.append('                <property id="%s" value="%s"/>' % (k, v))
        x.append('            </component>')
        c = {'type': ctype, 'name': name}
        pj = {}
        if 1 in p:
            pj['Enabled'] = {'value': p[1], 'type': 'UInt'}
        if 2 in p:
            pj['Visible'] = {'value': p[2], 'type': 'UInt'}
        if 3 in p:
            pj['Focusable'] = {'value': p[3], 'type': 'UInt'}
        if pj:
            c['properties'] = pj
        if rows is not None:
            c['rows'] = rows
        if cells is not None:
            c['cells'] = cells
        return cid, x, c

    def text_row(key, text, cell='Text'):
        s_id = sid(app_id, key)
        strings[s_id] = str(text)
        return {cell: {'value': s_id, 'type': 'StringId'}}

    def settings_items(items, subset=None, include_repo=True):
        by_key = {s['key']: s for s in spec.get('settings', [])}
        entries = list(subset) if isinstance(subset, list) else [s['key'] for s in spec.get('settings', []) if not s.get('hidden')]
        for ent in entries:
            if isinstance(ent, list):
                kindi, name = ent[0], ent[1]
                label = ent[2] if len(ent) > 2 else ''
                sub = ent[3] if len(ent) > 3 and isinstance(ent[3], str) else ''
                extra = ent[4] if len(ent) > 4 and isinstance(ent[4], dict) else (ent[3] if len(ent) > 3 and isinstance(ent[3], dict) else None)
                if kindi == 'twocol':
                    rows = [{'Text1stCol': {'value': str(label), 'type': 'Text'}, 'Text2ndCol': {'value': str(sub), 'type': 'Text'}}]
                elif kindi == 'tworow':
                    rows = [{'Text1stRow': {'value': str(label), 'type': 'Text'}, 'Text2ndRow': {'value': str(sub), 'type': 'Text'}}]
                else:
                    rows = [text_row(name, label)] if label else [{'Text': {'value': '', 'type': 'Text'}}]
                items.append(comp(kindi, name, rows=rows, extra_props=extra))
                continue
            s = by_key.get(ent)
            if not s:
                raise SystemExit('%s: unknown setting key %r in screen settings subset' % (app_id, ent))
            if s.get('hidden'):
                continue
            name = 'SET_' + s['key'].upper()
            if s['type'] == 'bool':
                items.append(comp('checkbox', name, rows=[text_row('SET_' + s['key'], s['label'])]))
            elif s['type'] == 'number' and isinstance(s.get('steps'), list) and len(s.get('steps')) >= 2:
                steps = s['steps']
                max_step = len(steps) - 1
                mid_ind = bool(min(steps) < 0 < max(steps))
                items.append(comp('slider', name, rows=[{
                    'TextDescription': {'value': str(s['label']), 'type': 'Text'},
                    'TextDescriptionVisible': {'value': True, 'type': 'Bool'},
                    'MiddleIndicatorVisible': {'value': mid_ind, 'type': 'Bool'},
                    'MinValue': {'value': 0, 'type': 'SInt'},
                    'MaxValue': {'value': max_step, 'type': 'SInt'},
                    'NumberOfSteps': {'value': max_step, 'type': 'SInt'},
                }]))
            elif s['type'] in ('choice', 'number'):
                values, labels = setting_options(s)
                did = nid()
                default_idx = values.index(s['default']) if s['default'] in values else 0
                items.append((did, ['            <component id="%d" type="dropDownMenu"/>' % did], {
                    'type': 'dropDownMenu',
                    'name': name,
                    'rows': [{'ItemText': {'value': str(lb), 'type': 'Text'}} for lb in labels],
                    'cells': {
                        'HeaderText': {'value': str(s['label']), 'type': 'Text'},
                        'SelectedItem': {'value': default_idx, 'type': 'UInt'},
                    },
                }))
            else:
                strings[sid(app_id, 'SET_' + s['key'])] = s['label']
                items.append(comp('tworow', name, rows=[{
                    'Text1stRow': {'value': str(s['label']), 'type': 'Text'},
                    'Text2ndRow': {'value': '', 'type': 'Text'},
                }]))
        if include_repo and spec.get('repoLink', True):
            repo_title = sid(app_id, 'REPO_CREDITS_TITLE')
            repo_link = sid(app_id, 'REPO_CREDITS_LINK')
            strings[repo_title] = spec.get('repoTitle', 'GitHub Repository')
            strings[repo_link] = spec.get('repoLink', '')
            items.append(comp('tworow', 'REPO_CREDITS', rows=[{
                'Text1stRow': {'value': repo_title, 'type': 'StringId'},
                'Text2ndRow': {'value': repo_link, 'type': 'StringId'},
            }]))

    for scr in screens:
        cid = nid()
        state_ids[scr['name']] = cid
        kind = scr.get('kind', 'list')
        widget = scr.get('widget') or ('LT_State_Laptimer' if kind == 'canvas' else 'LT_State_Wide' if kind in ('settings', 'menu') else 'LT_State_Regular_ContentHidden')
        cont = {'type': 'state', 'name': scr['name'], 'components': {}}
        x = ['    <container id="%d" type="state" widget="%s">' % (cid, widget)]
        if main_id is not None and scr.get('parent', True):
            parent_ref = scr.get('parent')
            pid = state_ids.get(parent_ref) if isinstance(parent_ref, str) and state_ids.get(parent_ref) else main_id
            x.append('        <property id="9" value="%d"/>' % pid)
            cont['properties'] = {'ParentState': {'value': pid, 'type': 'UInt'}}
        groups = []
        if kind == 'settings':
            items = []
            settings_items(items)
            groups.append(('List', items))
        else:
            items = []
            for it in scr.get('items', []):
                kindi, name = it[0], it[1]
                label = it[2] if len(it) > 2 else ''
                sub = it[3] if len(it) > 3 and isinstance(it[3], str) else ''
                extra = it[4] if len(it) > 4 and isinstance(it[4], dict) else (it[3] if len(it) > 3 and isinstance(it[3], dict) else None)
                if kindi == 'twocol':
                    rows = [{'Text1stCol': {'value': str(label), 'type': 'Text'}, 'Text2ndCol': {'value': str(sub), 'type': 'Text'}}]
                elif kindi == 'tworow':
                    rows = [{'Text1stRow': {'value': str(label), 'type': 'Text'}, 'Text2ndRow': {'value': str(sub), 'type': 'Text'}}]
                elif kindi == 'graphic':
                    rows = [{'Graphic': {'value': '', 'type': 'Text'}}]
                elif kindi == 'laptimer':
                    rows = [{}]
                else:
                    rows = [text_row(name, label)] if label else [{'Text': {'value': '', 'type': 'Text'}}]
                items.append(comp(kindi, name, rows=rows, extra_props=extra))
            if kind == 'menu' and scr.get('settings'):
                include_repo = scr.get('repoLink', scr.get('settings') is True)
                settings_items(items, scr.get('settings'), include_repo=include_repo)
            groups.append(('List', items))

        tid = nid()
        scr_title = scr.get('title', spec['title'])
        if scr.get('appendVersion') and spec.get('version'):
            scr_title = '%s v%s' % (scr_title, spec['version'])
        groups.append(('Titlebar', [(
            tid,
            ['            <component id="%d" type="title"/>' % tid],
            {'type': 'title', 'name': scr['name'] + '_TITLE',
             'rows': [text_row(scr['name'] + '_TITLE', scr_title)]},
        )]))
        for gname, gitems in groups:
            gid = nid()
            x.append('        <layoutGroup id="%d" name="%s">' % (gid, gname))
            if gname != 'Titlebar':
                x.append('            <property id="3" value="1"/>')
            for (ccid, cx, cc) in gitems:
                x += cx
                cont['components'][str(ccid)] = cc
            x.append('        </layoutGroup>')
        x.append('    </container>')
        xml += x
        ui['containers'][str(cid)] = cont
        if main_id is None:
            main_id = cid

    xml.append('</application>')
    return '\n'.join(xml) + '\n', ui, strings, state_ids


def promote_unicode_resources(ui, strings):
    """Promote static non-empty Text cells to stable StringIds + reserve dynamic UTF-8 slots."""
    counter = [0]

    def visit(obj):
        if isinstance(obj, dict):
            val = obj.get('value')
            if obj.get('type') == 'Text' and isinstance(val, str) and val:
                s_id = 'SID_CN_STATIC_%04d' % counter[0]
                counter[0] += 1
                strings[s_id] = val
                obj.update(value=s_id, type='StringId')
            else:
                for v in obj.values():
                    visit(v)
        elif isinstance(obj, list):
            for v in obj:
                visit(v)

    visit(ui)
    for n in range(DYNAMIC_TEXT_SLOTS):
        strings['SID_CN_DYNAMIC_%04d' % n] = ''
    if len(strings) > 1024:
        raise ValueError('HMI string bundle exceeds BMW 1024-resource budget (%d)' % len(strings))


def load_rhmi_locale_tables(adir, base_strings):
    """Build per-SDK-language RHMI string tables from apps/<id>/locales/*.json."""
    tables = {lang: base_strings for lang in LANGS}
    loc_dir = os.path.join(adir, 'locales')
    if not os.path.isdir(loc_dir):
        return tables

    for fn in sorted(os.listdir(loc_dir)):
        if not fn.endswith('.json'):
            continue
        code = fn[:-5]
        with open(os.path.join(loc_dir, fn), 'r', encoding='utf-8') as f:
            cat = json.load(f)
        rhmi_map = cat.get('rhmi') or {}
        if not isinstance(rhmi_map, dict) or not rhmi_map:
            continue
        sdk_langs = cat.get('rhmiTexts') or LOCALE_RHMI_FILES.get(code) or []
        if not sdk_langs:
            continue
        translated = {}
        for s_id, en_val in base_strings.items():
            translated[s_id] = rhmi_map.get(en_val, en_val) if en_val else en_val
        if len(translated) > 1024:
            raise ValueError('Locale %s RHMI string bundle exceeds 1024 budget (%d)' % (code, len(translated)))
        for sdk_lang in sdk_langs:
            tables[sdk_lang] = translated
    return tables


def manifest_for(spec):
    proxies = copy.deepcopy(PLATFORM_PROXIES)
    for iface, fields in (spec.get('signals') or {}).items():
        if isinstance(fields, dict):
            fields = dict(fields)
            inst = fields.pop('_instances', '1')
            entry = {'instances': inst}
            attrs = {k: v for k, v in fields.items() if not k.startswith('_')}
            meths = fields.get('_methods')
            evts = fields.get('_broadcasts')
            if attrs:
                entry['attributes'] = attrs
            if meths:
                entry['methods'] = meths
            if evts:
                entry['broadcasts'] = evts
        else:
            entry = '*'
        proxies[iface] = entry

    k = proxies.get(CLOCK_IFACE)
    if k is None:
        proxies[CLOCK_IFACE] = {'instances': '1', 'attributes': {CLOCK_FIELD: 'rs'}}
    elif isinstance(k, dict):
        k.setdefault('attributes', {}).setdefault(CLOCK_FIELD, 'rs')

    if TASU_IFACE in proxies or COND_IFACE in proxies:
        vc = proxies.get(COND_IFACE)
        if vc is None:
            proxies[COND_IFACE] = {'instances': '1', 'attributes': {f: 's' for f in COND_FIELDS}}
        elif isinstance(vc, dict):
            for f in COND_FIELDS:
                vc.setdefault('attributes', {}).setdefault(f, 's')

    return {'proxies': proxies, 'services': copy.deepcopy(PLATFORM_SERVICES)}


def fit_to_unit(manifest, spec, catalog=None):
    """Trim SOME/IP fields/methods/events/instances missing from this head unit's catalog."""
    cat_path = catalog or os.environ.get('MGU_SOMEIP_CATALOG', '/etc/oap/someip/someip-interfaces.json')
    if not os.path.isfile(cat_path):
        return {}
    try:
        with open(cat_path, encoding='utf-8') as f:
            db = json.load(f)
        have = db.get('interfaces')
        instance_ids = db.get('instanceIDs')
    except (OSError, ValueError, AttributeError):
        return {}
    if not isinstance(have, dict) or not have:
        return {}
    if not isinstance(instance_ids, dict):
        instance_ids = None

    signals = spec.get('signals') or {}
    reason = {i: f.get('_optional') for i, f in signals.items() if isinstance(f, dict) and f.get('_optional')}
    proxies = manifest['proxies']
    check_ifaces = list(signals)
    if COND_IFACE in proxies and COND_IFACE not in signals:
        check_ifaces.append(COND_IFACE)
        reason[COND_IFACE] = 'vehicle sleep guard'
    missing = {}

    def names(x):
        if isinstance(x, dict):
            return set(x)
        return {e.get('name') for e in (x or []) if isinstance(e, dict)}

    for iface in check_ifaces:
        entry = proxies.get(iface)
        if entry is None:
            continue
        unit = have.get(iface)
        if not isinstance(unit, dict):
            if iface in reason:
                del proxies[iface]
                missing[iface] = reason[iface]
            continue
        if not isinstance(entry, dict):
            continue
        gone = []
        inst = entry.get('instances')
        if instance_ids is not None and inst not in (None, '*'):
            known_inst = instance_ids.get(iface)
            asked = inst if isinstance(inst, list) else [inst]
            lost = [n for n in asked if '${' not in str(n) and not (isinstance(known_inst, dict) and known_inst.get(str(n)))]
            if lost:
                gone += ['instance ' + str(n) for n in lost]
                keep = [n for n in asked if n not in lost]
                if not keep:
                    del proxies[iface]
                    missing[iface + ': ' + ', '.join(gone)] = reason.get(iface) or 'these signals'
                    continue
                entry['instances'] = keep if isinstance(inst, list) else keep[0]

        attrs = entry.get('attributes')
        if isinstance(attrs, dict):
            fields = unit.get('fields') if isinstance(unit.get('fields'), dict) else {}
            for n, mode in list(attrs.items()):
                f = fields.get(n)
                if not isinstance(f, dict) or not isinstance(mode, str):
                    continue
                left = ''.join(c for c in mode if {'r': 'getter', 's': 'notifier', 'w': 'setter'}.get(c, '') in f or c not in 'rsw')
                if left != mode:
                    gone.append('%s (%s)' % (n, ''.join(c for c in mode if c not in left)))
                    if left:
                        attrs[n] = left
                    else:
                        del attrs[n]
            if not attrs:
                del entry['attributes']

        for key, part in (('attributes', 'fields'), ('methods', 'methods'), ('broadcasts', 'events')):
            asked = entry.get(key)
            if not asked:
                continue
            known = names(unit.get(part))
            lost = [n for n in asked if n not in known]
            if not lost:
                continue
            gone += lost
            if isinstance(asked, dict):
                entry[key] = {n: v for n, v in asked.items() if n in known}
            else:
                entry[key] = [n for n in asked if n in known]
            if not entry[key]:
                del entry[key]

        if gone:
            missing[iface + ': ' + ', '.join(gone)] = reason.get(iface) or 'these signals'
            if not any(entry.get(k) for k in ('attributes', 'methods', 'broadcasts')):
                del proxies[iface]
    return missing


def gz_header_free(path):
    """Deterministic gzip stream with mtime=0 (avoids BMW head-unit post-2106 clock errors)."""
    return gzip.GzipFile(path, 'wb', mtime=0)


def copy_tree_clean(src, dst):
    """Copy directory tree recursively while skipping macOS metadata files."""
    os.makedirs(dst, exist_ok=True)
    for entry in sorted(os.listdir(src)):
        if entry == '.DS_Store' or entry.startswith('._'):
            continue
        sp = os.path.join(src, entry)
        dp = os.path.join(dst, entry)
        if os.path.isdir(sp):
            copy_tree_clean(sp, dp)
        else:
            shutil.copy(sp, dp)


def write_json(path, obj, indent=None, ensure_ascii=True, separators=None):
    with open(path, 'w', encoding='utf-8', newline='\n') as f:
        json.dump(obj, f, indent=indent, ensure_ascii=ensure_ascii, separators=separators)


def build_app(root, app_id, preview_only=False, omit_sdk=False, stub_sdk=False):
    apps_dir = os.path.join(root, 'apps')
    dist_dir = os.path.join(root, 'dist')
    sdk_dir = os.path.join(root, 'oap-sdk')
    adir = os.path.join(apps_dir, app_id)
    spec_path = os.path.join(adir, 'app.json')
    if not os.path.isfile(spec_path):
        raise SystemExit('App manifest not found: %s' % spec_path)

    if not preview_only and not omit_sdk and not all(os.path.isfile(os.path.join(sdk_dir, n)) for n in ('index.js', 'package.json')):
        if stub_sdk or os.environ.get('OAP_STUB_SDK') == '1':
            os.makedirs(sdk_dir, exist_ok=True)
            with open(os.path.join(sdk_dir, 'index.js'), 'w', encoding='utf-8', newline='\n') as f:
                f.write("'use strict';\n// Local bench/dev stub for oap-sdk so build runs off-car. Never ship this.\nthrow new Error('BENCH_STUB oap-sdk');\n")
            write_json(os.path.join(sdk_dir, 'package.json'),
                       {'name': 'oap-sdk', 'version': '0.0.0-bench-stub', 'main': 'index.js'}, indent=2)
        else:
            raise SystemExit('BMW oap-sdk is missing in %s; pass --omit-sdk (MGU Store) or --stub-sdk (local dev/tests).' % sdk_dir)

    with open(spec_path, 'r', encoding='utf-8') as f:
        spec = json.load(f)
    spec.setdefault('id', app_id)
    app_id = spec['id']
    ver = spec['version']

    stage = os.path.join(dist_dir, app_id)
    shutil.rmtree(stage, ignore_errors=True)
    src = os.path.join(stage, 'source')
    js_dir = os.path.join(src, 'javascript')
    os.makedirs(os.path.join(js_dir, 'lib'))
    os.makedirs(os.path.join(src, 'config'))
    if not omit_sdk:
        os.makedirs(os.path.join(src, 'node_modules', 'oap-sdk'))

    manifest = manifest_for(spec)
    missing = fit_to_unit(manifest, spec)
    for what, loses in missing.items():
        print('  this unit has no %s - built without it: %s' % (what, loses))

    xml, uidesc, strings, state_ids = build_ui(spec)
    promote_unicode_resources(uidesc, strings)
    for _, tbl in (spec.get('strings') or {}).items():
        strings.update(tbl)
    locale_tables = load_rhmi_locale_tables(adir, strings)

    # --- source/ metadata & permissions ---
    pkg = {
        'name': app_id,
        'version': ver,
        'description': spec.get('description', spec['title']),
        'main': 'javascript/app.js',
        'private': False,
        'author': spec.get('vendor', 'custom'),
        'license': spec.get('license', 'GPL-3.0-only'),
        'engines': {'node': '>=8.7.0'},
        'oapAppSettings': {
            'maxDiskUsage': spec.get('maxDiskUsage', 20971520),
            'cpuLimit': spec.get('cpuLimit', 60),
            'memoryThresholdKB': spec.get('memoryKB', 196608),
            'priority': 'PRIO_LOW',
            'visibility': 'FOREGROUND',
            'latencyClass': 'FOREGROUND',
            'loggingId': spec['loggingId'],
            'userLoginRequired': False,
            'backgroundPriority': 200,
            'someipManifest': 'manifest.json',
        },
    }
    st = spec.get('startType') or ('autostart' if spec.get('autostart') else None)
    if st is not None:
        if st not in ('manually', 'autostart', 'lum'):
            raise SystemExit('%s: invalid startType %r' % (app_id, st))
        pkg['mguAppStartType'] = st
    if spec.get('internet'):
        pkg['mguInternet'] = True
    if spec.get('mguHmi'):
        pkg['mguHmi'] = spec['mguHmi']

    write_json(os.path.join(src, 'package.json'), pkg, indent=2)
    write_json(os.path.join(src, 'manifest.json'), manifest, indent=2)
    perms_src = os.path.join(SCRIPT_DIR, 'permissions.json')
    shutil.copy(perms_src, os.path.join(src, 'permissions.json'))
    write_json(os.path.join(src, 'npm-shrinkwrap.json'), {'name': app_id, 'version': ver, 'lockfileVersion': 1})
    write_json(os.path.join(src, 'config', 'base.json'), {
        'rhmiLoadingEnabled': True,
        'entryPointLoadingEnabled': True,
        'settings': {app_id: spec.get('config', {})},
    }, indent=2)

    # --- source/javascript/ app code, lib/, locales/, vector packs ---
    for entry in sorted(os.listdir(adir)):
        if entry == '.DS_Store' or entry.startswith('._'):
            continue
        ep = os.path.join(adir, entry)
        if os.path.isfile(ep):
            if entry.endswith('.js'):
                dst_name = 'app.js' if entry == 'main.js' else entry
                shutil.copy(ep, os.path.join(js_dir, dst_name))
            elif entry.endswith('.pack') or entry in ('LICENSE', 'NOTICE'):
                shutil.copy(ep, os.path.join(js_dir, entry))

    lib_src = os.path.join(adir, 'lib')
    if os.path.isdir(lib_src):
        copy_tree_clean(lib_src, os.path.join(js_dir, 'lib'))

    locales_src = os.path.join(adir, 'locales')
    if os.path.isdir(locales_src):
        locales_dst = os.path.join(js_dir, 'locales')
        os.makedirs(locales_dst, exist_ok=True)
        for fn in sorted(os.listdir(locales_src)):
            if not fn.endswith('.json'):
                continue
            with open(os.path.join(locales_src, fn), 'r', encoding='utf-8') as f:
                obj = json.load(f)
            write_json(os.path.join(locales_dst, fn), obj, ensure_ascii=False, separators=(',', ':'))

    lic_root = os.path.join(root, 'LICENSE')
    if os.path.isfile(lic_root) and not os.path.exists(os.path.join(js_dir, 'LICENSE')):
        shutil.copy(lic_root, os.path.join(js_dir, 'LICENSE'))
    if spec.get('bundleNotices') and not os.path.exists(os.path.join(js_dir, 'NOTICE')):
        lines = spec['bundleNotices']
        ntxt = ('\n'.join(lines) if isinstance(lines, list) else str(lines)).rstrip() + '\n'
        with open(os.path.join(js_dir, 'NOTICE'), 'w', encoding='utf-8', newline='\n') as f:
            f.write(ntxt)

    if missing:
        write_json(os.path.join(js_dir, 'lib', 'missing-interfaces.json'), missing, indent=1)

    rt_spec = {k: spec.get(k) for k in ('id', 'title', 'version', 'screens', 'settings', 'config')}
    rt_spec['stateIds'] = state_ids
    write_json(os.path.join(js_dir, 'lib', 'app-spec.json'), rt_spec, indent=1)

    if preview_only:
        print('%s %s: offline preview in %s (NO SDK, NOT INSTALLABLE)' % (app_id, ver, stage))
        return

    if not omit_sdk:
        shutil.copy(os.path.join(sdk_dir, 'index.js'), os.path.join(src, 'node_modules', 'oap-sdk', 'index.js'))
        shutil.copy(os.path.join(sdk_dir, 'package.json'), os.path.join(src, 'node_modules', 'oap-sdk', 'package.json'))

    # --- rhmiData: package format (source/rhmiData) and installed format (stage/rhmiData) ---
    icon = app_id + '_icon.png'
    icon_src = os.path.join(adir, 'icon.png')
    if not os.path.isfile(icon_src):
        raise SystemExit('%s: missing icon file %s' % (app_id, icon_src))

    app_json = {
        'schemaVersion': '1.3.0',
        'application': {
            'uuid': u(app_id, 'app'),
            'type': 'OnlineApp',
            'name': app_id,
            'vendor': spec.get('vendor', 'custom'),
            'version': ver,
            'defaultLanguage': 'en_GB',
            'stringBundleUuid': u(app_id, 'strings'),
            'resourceBundleUuid': u(app_id, 'resources'),
            'entryPoints': [{
                'name': app_id.upper() + '_ENTRY',
                'uuid': u(app_id, 'entry'),
                'textId': sid(app_id, 'TITLE'),
                'icon': icon,
                'insertionStateId': 20974,
                'insertionFocusId': 2,
                'insertionMode': 'INSERT_BELOW',
                'insertionOrder': 0,
                'insertionPriority': 0,
                'previewType': 'NONE',
                'bookmarkable': True,
                'private': False,
                'appearance': 'DEFAULT',
                'isGroupHeader': False,
                'insertionGroup': 0,
            }],
        },
    }

    pr = os.path.join(src, 'rhmiData')
    os.makedirs(os.path.join(pr, 'variantGroups', 'Common', 'texts'))
    os.makedirs(os.path.join(pr, 'variantGroups', 'Common', 'images'))
    os.makedirs(os.path.join(pr, 'uiDescriptions', 'ID7'))

    pj = copy.deepcopy(app_json)
    pj['application']['uiDescriptions'] = [{
        'applicationFilePath': './uiDescriptions/ID7/application.xml',
        'uiDescriptionFilePath': './uiDescriptions/ID7/uiDescription.json',
        'hmi': ['ID7'],
    }]
    pj['application']['variantGroups'] = [{
        'stringsPath': './variantGroups/Common/texts',
        'resourcesPath': './variantGroups/Common/images',
        'hmi': ['ID7'],
        'brands': ['BMW'],
    }]
    write_json(os.path.join(pr, 'application.json'), pj, indent=2)
    with open(os.path.join(pr, 'uiDescriptions', 'ID7', 'application.xml'), 'w', encoding='utf-8', newline='\n') as f:
        f.write(xml)
    write_json(os.path.join(pr, 'uiDescriptions', 'ID7', 'uiDescription.json'), uidesc, indent=1)
    for lang, tbl in sorted(locale_tables.items()):
        write_json(os.path.join(pr, 'variantGroups', 'Common', 'texts', lang + '.json'),
                   tbl, ensure_ascii=False, separators=(',', ':'))
    shutil.copy(icon_src, os.path.join(pr, 'variantGroups', 'Common', 'images', icon))

    ir = os.path.join(stage, 'rhmiData')
    os.makedirs(os.path.join(ir, 'uiDescription'))
    os.makedirs(os.path.join(ir, 'strings'))
    os.makedirs(os.path.join(ir, 'resources'))
    ij = copy.deepcopy(app_json)
    ij['application'].update({
        'entryPointsStringBundleUuid': u(app_id, 'ep-strings'),
        'entryPointsResourceBundleUuid': u(app_id, 'ep-resources'),
        'externalDialogStringBundleUuid': u(app_id, 'ed-strings'),
        'bookmarkUuidPool': [u(app_id, 'bookmarks'), 1, 2, 3, 4, 5, 6, 7],
    })
    write_json(os.path.join(ir, 'application.json'), ij, separators=(',', ':'))
    with open(os.path.join(ir, 'uiDescription', 'application.xml'), 'w', encoding='utf-8', newline='\n') as f:
        f.write(xml)
    write_json(os.path.join(ir, 'uiDescription', 'uiDescription.json'), uidesc, indent=1)
    for lang, tbl in sorted(locale_tables.items()):
        write_json(os.path.join(ir, 'strings', lang + '.json'),
                   tbl, ensure_ascii=False, separators=(',', ':'))
    shutil.copy(icon_src, os.path.join(ir, 'resources', icon))

    # --- installer helper & metadata ---
    copy_tree_clean(os.path.join(SCRIPT_DIR, 'oapgen'), os.path.join(stage, 'oapgen'))
    meta = {'id': app_id, 'version': ver, 'title': spec['title'], 'native': NATIVE, 'kit': 1}
    optional = {i: f['_optional'] for i, f in (spec.get('signals') or {}).items() if isinstance(f, dict) and f.get('_optional')}
    if optional:
        meta['optional'] = optional
    write_json(os.path.join(stage, 'meta.json'), meta, indent=1)

    # --- deterministic archives ---
    os.makedirs(dist_dir, exist_ok=True)
    tgz_path = os.path.join(dist_dir, '%s@%s.tgz' % (app_id, ver))
    with gz_header_free(tgz_path) as gz, tarfile.open(fileobj=gz, mode='w') as tf:
        tf.add(src, arcname='package')

    if os.environ.get('MGU_OUT'):
        shutil.rmtree(stage, ignore_errors=True)
        for fn in os.listdir(dist_dir):
            if fn.startswith(app_id + '@') and fn.endswith('.mgu'):
                try:
                    os.remove(os.path.join(dist_dir, fn))
                except OSError:
                    pass
        print('%s %s: %s (%d KiB), %d screens' % (
            app_id, ver, os.path.relpath(tgz_path, root), os.path.getsize(tgz_path) // 1024, len(uidesc['containers'])))
        return

    mgu_path = os.path.join(dist_dir, '%s@%s.mgu' % (app_id, ver))
    with gz_header_free(mgu_path) as gz, tarfile.open(fileobj=gz, mode='w') as tf:
        for entry in ('meta.json', 'source', 'rhmiData', 'oapgen'):
            ep = os.path.join(stage, entry)
            if os.path.exists(ep):
                tf.add(ep, arcname=entry)

    print('%s %s: %s (%d KiB), %s (%d KiB), %d screens, states %s' % (
        app_id, ver,
        os.path.relpath(tgz_path, root), os.path.getsize(tgz_path) // 1024,
        os.path.relpath(mgu_path, root), os.path.getsize(mgu_path) // 1024,
        len(uidesc['containers']), state_ids,
    ))


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('--app-root', default=None, help='Root directory of the app repository')
    parser.add_argument('--preview-only', action='store_true', help='Stage offline preview without SDK or archives')
    parser.add_argument('--stub-sdk', action='store_true', help='Generate local bench stub oap-sdk/ if missing')
    parser.add_argument('--omit-sdk', action='store_true', help='Omit node_modules/oap-sdk (MGU Store links donor SDK on unit)')
    parser.add_argument('apps', nargs='*', help='App ID(s) under apps/ (defaults to all)')
    args = parser.parse_args()

    root = os.path.abspath(args.app_root) if args.app_root else DEFAULT_ROOT
    apps_dir = os.path.join(root, 'apps')
    ids = args.apps or sorted(
        d for d in os.listdir(apps_dir)
        if os.path.isfile(os.path.join(apps_dir, d, 'app.json'))
    )
    omit_sdk = args.omit_sdk or os.environ.get('OAP_OMIT_SDK') == '1'
    for app_id in ids:
        build_app(root, app_id, preview_only=args.preview_only, omit_sdk=omit_sdk, stub_sdk=args.stub_sdk)


if __name__ == '__main__':
    main()

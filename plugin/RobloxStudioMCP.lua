local HttpService = game:GetService("HttpService")
local ChangeHistoryService = game:GetService("ChangeHistoryService")
local Selection = game:GetService("Selection")
local LogService = game:GetService("LogService")
local RunService = game:GetService("RunService")
local TweenService = game:GetService("TweenService")
local KeyframeSequenceProvider = game:GetService("KeyframeSequenceProvider")
local ScriptEditorService = nil
pcall(function()
	ScriptEditorService = game:GetService("ScriptEditorService")
end)

local DEFAULT_PORT = 44771
local HEARTBEAT_INTERVAL = 3
local LOG_BUFFER_MAX = 200
local PREVIEW_TTL_SECONDS = 45

local port = tonumber(plugin:GetSetting("MCPBridgePort")) or DEFAULT_PORT
local baseUrl = "http://localhost:" .. tostring(port)
local sessionId = HttpService:GenerateGUID(false)

local enabled = false
local connected = false
local lastError = nil
local loopToken = 0
local logBuffer = {}
local activePreview = nil
local activeViewport = nil

local toolbar = plugin:CreateToolbar("MCP Bridge")
local toggleButton = toolbar:CreateButton(
	"MCPBridgeToggle",
	"Toggle local Roblox Studio MCP Bridge",
	"rbxassetid://4458901886",
	"MCP Bridge: ON/OFF"
)
toggleButton.ClickableWhenViewportHidden = true

local function updateButtonUi(statusText)
	if not enabled then
		toggleButton.Icon = "rbxassetid://4458901886"
		toggleButton:SetActive(false)
		return
	end
	toggleButton:SetActive(true)
	if statusText then
		plugin:SetSetting("MCPBridgeLastStatus", statusText)
	end
end

local function round(n, decimals)
	local mult = 10 ^ (decimals or 4)
	return math.floor(n * mult + 0.5) / mult
end

local function formatLevel(msgType)
	if msgType == Enum.MessageType.MessageError then
		return "error"
	elseif msgType == Enum.MessageType.MessageWarning then
		return "warning"
	elseif msgType == Enum.MessageType.MessageInfo then
		return "info"
	end
	return "output"
end

local function appendLog(message, msgType)
	local entry = {
		timestamp = os.date("!%Y-%m-%dT%H:%M:%SZ"),
		epoch_ms = math.floor(DateTime.now().UnixTimestampMillis),
		level = formatLevel(msgType),
		messageType = tostring(msgType),
		message = tostring(message),
	}
	table.insert(logBuffer, entry)
	if #logBuffer > LOG_BUFFER_MAX then
		table.remove(logBuffer, 1)
	end
end

local logConn = LogService.MessageOut:Connect(function(message, msgType)
	appendLog(message, msgType)
end)

local function getFullPath(inst)
	if inst == game then
		return "game"
	end
	local parts = {}
	local cur = inst
	while cur and cur ~= game do
		table.insert(parts, 1, cur.Name)
		cur = cur.Parent
	end
	return "game." .. table.concat(parts, ".")
end

local function splitPath(pathStr)
	local segments = {}
	local i = 1
	local len = #pathStr
	while i <= len do
		local ch = pathStr:sub(i, i)
		if ch == "." then
			i += 1
		elseif ch == "[" then
			local closeIdx = pathStr:find("]", i + 1, true)
			if not closeIdx then
				table.insert(segments, pathStr:sub(i + 1))
				break
			end
			local inner = pathStr:sub(i + 1, closeIdx - 1)
			inner = inner:gsub("^['\"]", ""):gsub("['\"]$", "")
			table.insert(segments, inner)
			i = closeIdx + 1
		else
			local nextDot = pathStr:find("[%.%[]", i)
			if nextDot then
				table.insert(segments, pathStr:sub(i, nextDot - 1))
				i = nextDot
			else
				table.insert(segments, pathStr:sub(i))
				break
			end
		end
	end
	return segments
end

local function resolvePath(pathStr)
	if not pathStr or pathStr == "" or pathStr == "game" then
		return game
	end
	if pathStr == "SELECTION" then
		local sel = Selection:Get()
		if #sel == 0 then
			return nil, "No instance is currently selected in Roblox Studio"
		end
		return sel[1]
	end

	local segments = splitPath(pathStr)
	if #segments == 0 then
		return game
	end
	if segments[1] == "game" then
		table.remove(segments, 1)
	end
	if #segments == 0 then
		return game
	end

	local current = nil
	local first = segments[1]
	local okService, svc = pcall(function()
		return game:GetService(first)
	end)
	if okService and svc then
		current = svc
	elseif first == "Workspace" or first == "workspace" then
		current = workspace
	else
		current = game:FindFirstChild(first)
	end

	if not current then
		return nil, "Path not found: " .. pathStr .. " (missing '" .. first .. "')"
	end

	for idx = 2, #segments do
		local seg = segments[idx]
		local child = current:FindFirstChild(seg)
		if not child then
			return nil, "Path not found: " .. pathStr .. " (missing '" .. seg .. "' under " .. getFullPath(current) .. ")"
		end
		current = child
	end

	return current
end

local function serializeValue(val, depth, seen)
	depth = depth or 0
	if depth > 6 then
		return "<max depth>"
	end
	local t = typeof(val)
	if t == "nil" or t == "boolean" or t == "string" then
		return val
	elseif t == "number" then
		if val ~= val then
			return "NaN"
		elseif val == math.huge then
			return "inf"
		elseif val == -math.huge then
			return "-inf"
		end
		return round(val, 4)
	elseif t == "Vector3" then
		return { round(val.X, 4), round(val.Y, 4), round(val.Z, 4) }
	elseif t == "Vector2" then
		return { round(val.X, 4), round(val.Y, 4) }
	elseif t == "CFrame" then
		local rx, ry, rz = val:ToEulerAnglesXYZ()
		return {
			pos = { round(val.X, 4), round(val.Y, 4), round(val.Z, 4) },
			rot_deg = { round(math.deg(rx), 3), round(math.deg(ry), 3), round(math.deg(rz), 3) },
		}
	elseif t == "Color3" then
		return {
			r = round(val.R, 4),
			g = round(val.G, 4),
			b = round(val.B, 4),
			hex = "#" .. val:ToHex(),
		}
	elseif t == "ColorSequence" then
		local kps = {}
		for _, kp in ipairs(val.Keypoints) do
			table.insert(kps, {
				time = round(kp.Time, 4),
				color = serializeValue(kp.Value, depth + 1, seen),
			})
		end
		return kps
	elseif t == "NumberSequence" then
		local kps = {}
		for _, kp in ipairs(val.Keypoints) do
			table.insert(kps, {
				time = round(kp.Time, 4),
				value = round(kp.Value, 4),
				envelope = round(kp.Envelope, 4),
			})
		end
		return kps
	elseif t == "NumberRange" then
		return { min = round(val.Min, 4), max = round(val.Max, 4) }
	elseif t == "EnumItem" then
		return tostring(val)
	elseif t == "UDim" then
		return { scale = round(val.Scale, 4), offset = round(val.Offset, 4) }
	elseif t == "UDim2" then
		return {
			x = { scale = round(val.X.Scale, 4), offset = round(val.X.Offset, 4) },
			y = { scale = round(val.Y.Scale, 4), offset = round(val.Y.Offset, 4) },
		}
	elseif t == "BrickColor" then
		return { name = val.Name, number = val.Number }
	elseif t == "Rect" then
		return {
			min = { round(val.Min.X, 4), round(val.Min.Y, 4) },
			max = { round(val.Max.X, 4), round(val.Max.Y, 4) },
		}
	elseif t == "Instance" then
		return getFullPath(val)
	elseif t == "Font" then
		return { family = val.Family, weight = tostring(val.Weight), style = tostring(val.Style) }
	elseif t == "table" then
		seen = seen or {}
		if seen[val] then
			return "<circular>"
		end
		seen[val] = true
		local isArray = true
		local count = 0
		for k in pairs(val) do
			count += 1
			if type(k) ~= "number" or k < 1 or k ~= math.floor(k) then
				isArray = false
			end
		end
		if isArray and count == #val then
			local out = {}
			for i = 1, math.min(#val, 200) do
				out[i] = serializeValue(val[i], depth + 1, seen)
			end
			seen[val] = nil
			return out
		else
			local out = {}
			local emitted = 0
			for k, v in pairs(val) do
				emitted += 1
				if emitted > 200 then
					out["__truncated"] = true
					break
				end
				out[tostring(k)] = serializeValue(v, depth + 1, seen)
			end
			seen[val] = nil
			return out
		end
	end
	return tostring(val)
end

local CLASS_PROPERTIES = {
	BasePart = { "Anchored", "CanCollide", "CanTouch", "CanQuery", "CastShadow", "Color", "Material", "Position", "Orientation", "CFrame", "Size", "Transparency", "BrickColor", "Reflectance", "Massless" },
	MeshPart = { "MeshId", "TextureID" },
	Model = { "PrimaryPart", "WorldPivot" },
	Humanoid = { "RigType", "Health", "MaxHealth", "WalkSpeed", "JumpPower", "HipHeight" },
	Motor6D = { "Part0", "Part1", "C0", "C1", "Transform", "Enabled", "CurrentAngle" },
	Bone = { "CFrame", "Transform", "WorldCFrame" },
	Attachment = { "CFrame", "Position", "Orientation", "Visible" },
	ParticleEmitter = { "Enabled", "Texture", "Color", "Size", "Transparency", "Lifetime", "Rate", "Speed", "SpreadAngle", "Acceleration", "Drag", "LightEmission", "LightInfluence", "ZOffset", "Orientation", "EmissionDirection", "RotSpeed", "Rotation", "Squash", "TimeScale" },
	Beam = { "Enabled", "Attachment0", "Attachment1", "Texture", "Color", "Transparency", "Width0", "Width1", "LightEmission", "LightInfluence", "CurveSize0", "CurveSize1", "FaceCamera", "Segments", "TextureSpeed", "TextureLength" },
	Trail = { "Enabled", "Attachment0", "Attachment1", "Texture", "Color", "Transparency", "Lifetime", "MinLength", "LightEmission", "LightInfluence", "WidthScale" },
	Light = { "Enabled", "Color", "Brightness", "Range", "Shadows" },
	Sound = { "SoundId", "Volume", "PlaybackSpeed", "Looped", "Playing", "RollOffMode" },
	Camera = { "CFrame", "Focus", "CameraType", "FieldOfView", "CameraSubject" },
	GuiObject = { "Position", "Size", "AnchorPoint", "Visible", "BackgroundColor3", "BackgroundTransparency", "BorderSizePixel", "ZIndex", "Rotation", "LayoutOrder" },
	TextLabel = { "Text", "TextColor3", "TextSize", "TextScaled", "FontFace" },
	TextButton = { "Text", "TextColor3", "TextSize", "TextScaled", "FontFace" },
	KeyframeSequence = { "Loop", "Priority" },
	Keyframe = { "Time" },
	Pose = { "CFrame", "Weight", "EasingStyle", "EasingDirection" },
	KeyframeMarker = { "Value" },
	ValueBase = { "Value" },
	LuaSourceContainer = { "Enabled", "RunContext" },
}

local function readProperties(inst, propertyFilter)
	local props = {}
	if propertyFilter and #propertyFilter > 0 then
		for _, propName in ipairs(propertyFilter) do
			local ok, val = pcall(function()
				return inst[propName]
			end)
			if ok then
				props[propName] = serializeValue(val)
			end
		end
		return props
	end

	local tried = {}
	for className, list in pairs(CLASS_PROPERTIES) do
		if inst:IsA(className) then
			for _, propName in ipairs(list) do
				if not tried[propName] then
					tried[propName] = true
					local ok, val = pcall(function()
						return inst[propName]
					end)
					if ok then
						props[propName] = serializeValue(val)
					end
				end
			end
		end
	end
	return props
end

local function withRecording(recordingName, fn)
	local recId = nil
	local okBegin, resBegin = pcall(function()
		return ChangeHistoryService:TryBeginRecording(recordingName, recordingName)
	end)
	if okBegin then
		recId = resBegin
	end

	local results = table.pack(xpcall(fn, debug.traceback))
	local ok = results[1]

	if recId then
		pcall(function()
			local op = ok and Enum.FinishRecordingOperation.Commit or Enum.FinishRecordingOperation.Cancel
			ChangeHistoryService:FinishRecording(recId, op)
		end)
	end

	if not ok then
		error(results[2], 0)
	end
	return table.unpack(results, 2, results.n)
end

local function buildNode(inst, depth, maxDepth, includeProps, propFilter, maxChildren)
	local children = inst:GetChildren()
	local node = {
		name = inst.Name,
		className = inst.ClassName,
		path = getFullPath(inst),
		childCount = #children,
	}
	if includeProps then
		node.properties = readProperties(inst, propFilter)
	end
	if depth < maxDepth and #children > 0 then
		node.children = {}
		local limit = math.min(#children, maxChildren)
		for i = 1, limit do
			table.insert(
				node.children,
				buildNode(children[i], depth + 1, maxDepth, includeProps, propFilter, maxChildren)
			)
		end
		if #children > maxChildren then
			node.truncatedChildren = #children - maxChildren
		end
	end
	return node
end

local function opInspect(payload)
	local pathStr = payload.path or "game"
	local depth = math.clamp(tonumber(payload.depth) or 2, 0, 10)
	local includeSelection = payload.include_selection == true
	local includeProps = payload.include_properties == true
	local propFilter = payload.property_filter
	local maxChildren = math.clamp(tonumber(payload.max_children) or 100, 1, 500)

	local root, err = resolvePath(pathStr)
	if not root then
		error(err, 0)
	end

	local result = {
		tree = buildNode(root, 0, depth, includeProps, propFilter, maxChildren),
	}

	if includeSelection then
		local selList = {}
		for _, item in ipairs(Selection:Get()) do
			table.insert(selList, {
				name = item.Name,
				className = item.ClassName,
				path = getFullPath(item),
			})
		end
		result.selection = selList
	end

	return result
end

local function collectRigJoints(rig)
	local motors = {}
	local bones = {}
	local parts = {}
	local motorByPart1 = {}
	local childrenByPart0 = {}

	for _, desc in ipairs(rig:GetDescendants()) do
		if desc:IsA("BasePart") then
			table.insert(parts, desc)
		elseif desc:IsA("Motor6D") then
			table.insert(motors, desc)
			if desc.Part1 then
				motorByPart1[desc.Part1.Name] = desc
			end
			if desc.Part0 and desc.Part1 then
				if not childrenByPart0[desc.Part0.Name] then
					childrenByPart0[desc.Part0.Name] = {}
				end
				table.insert(childrenByPart0[desc.Part0.Name], desc.Part1.Name)
			end
		elseif desc:IsA("Bone") then
			table.insert(bones, desc)
		end
	end

	return parts, motors, bones, motorByPart1, childrenByPart0
end

local function detectRigType(rig, parts)
	local partSet = {}
	for _, p in ipairs(parts) do
		partSet[p.Name] = true
	end
	local humanoid = rig:FindFirstChildOfClass("Humanoid")
	if humanoid then
		if humanoid.RigType == Enum.HumanoidRigType.R15 then
			return "R15"
		elseif humanoid.RigType == Enum.HumanoidRigType.R6 then
			return "R6"
		end
	end
	if partSet["UpperTorso"] and partSet["LowerTorso"] then
		return "R15"
	elseif partSet["Torso"] and partSet["Left Arm"] and partSet["Right Arm"] then
		return "R6"
	end
	return "Custom"
end

local function findRigRootName(rig, motors, motorByPart1)
	local hrp = rig:FindFirstChild("HumanoidRootPart")
	if hrp and hrp:IsA("BasePart") then
		return hrp.Name
	end
	if rig:IsA("Model") and rig.PrimaryPart then
		return rig.PrimaryPart.Name
	end
	for _, m in ipairs(motors) do
		if m.Part0 and not motorByPart1[m.Part0.Name] then
			return m.Part0.Name
		end
	end
	return nil
end

local function opInspectRig(payload)
	local rig, err = resolvePath(payload.rig_path or "SELECTION")
	if not rig then
		error(err, 0)
	end
	if not rig:IsA("Model") then
		error("Target is not a Model/Rig: " .. getFullPath(rig) .. " (" .. rig.ClassName .. ")", 0)
	end

	local parts, motors, bones, motorByPart1 = collectRigJoints(rig)
	local rigType = detectRigType(rig, parts)
	local hrp = rig:FindFirstChild("HumanoidRootPart")

	local partInfo = {}
	for _, p in ipairs(parts) do
		table.insert(partInfo, {
			name = p.Name,
			className = p.ClassName,
			size = serializeValue(p.Size),
			path = getFullPath(p),
		})
	end

	local motorInfo = {}
	for _, m in ipairs(motors) do
		table.insert(motorInfo, {
			name = m.Name,
			path = getFullPath(m),
			part0 = m.Part0 and m.Part0.Name or nil,
			part1 = m.Part1 and m.Part1.Name or nil,
			c0 = serializeValue(m.C0),
			c1 = serializeValue(m.C1),
			enabled = m.Enabled,
		})
	end

	local boneInfo = {}
	for _, b in ipairs(bones) do
		table.insert(boneInfo, {
			name = b.Name,
			path = getFullPath(b),
			parent = b.Parent and b.Parent.Name or nil,
			cframe = serializeValue(b.CFrame),
			transform = serializeValue(b.Transform),
		})
	end

	local animSavesNames = {}
	local animSaves = rig:FindFirstChild("AnimSaves")
	if animSaves then
		for _, child in ipairs(animSaves:GetChildren()) do
			table.insert(animSavesNames, {
				name = child.Name,
				className = child.ClassName,
				path = getFullPath(child),
			})
		end
	end

	return {
		name = rig.Name,
		path = getFullPath(rig),
		rig_type = rigType,
		root_part_name = findRigRootName(rig, motors, motorByPart1),
		primary_part = rig.PrimaryPart and {
			name = rig.PrimaryPart.Name,
			size = serializeValue(rig.PrimaryPart.Size),
			cframe = serializeValue(rig.PrimaryPart.CFrame),
		} or nil,
		humanoid_root_part = (hrp and hrp:IsA("BasePart")) and {
			name = hrp.Name,
			size = serializeValue(hrp.Size),
			cframe = serializeValue(hrp.CFrame),
		} or nil,
		parts = partInfo,
		motor6ds = motorInfo,
		bones = boneInfo,
		anim_saves = animSavesNames,
	}
end

local POSE_EASING_ALIAS = {
	Linear = Enum.PoseEasingStyle.Linear,
	Constant = Enum.PoseEasingStyle.Constant,
	Elastic = Enum.PoseEasingStyle.Elastic,
	Cubic = Enum.PoseEasingStyle.Cubic,
	CubicV2 = Enum.PoseEasingStyle.CubicV2,
	Bounce = Enum.PoseEasingStyle.Bounce,
	Quad = Enum.PoseEasingStyle.CubicV2,
	Sine = Enum.PoseEasingStyle.CubicV2,
}

local function parsePoseEasingStyle(name)
	if not name then
		return Enum.PoseEasingStyle.Linear
	end
	if POSE_EASING_ALIAS[name] then
		return POSE_EASING_ALIAS[name]
	end
	local ok, val = pcall(function()
		return Enum.PoseEasingStyle[name]
	end)
	if ok and val then
		return val
	end
	return Enum.PoseEasingStyle.Linear
end

local function parsePoseEasingDirection(name)
	if not name then
		return Enum.PoseEasingDirection.In
	end
	local ok, val = pcall(function()
		return Enum.PoseEasingDirection[name]
	end)
	if ok and val then
		return val
	end
	return Enum.PoseEasingDirection.In
end

local function buildPoseCFrame(spec)
	local pos = spec.pos or { 0, 0, 0 }
	local rot = spec.rot_deg or { 0, 0, 0 }
	local order = spec.euler_order or "XYZ"
	local rx, ry, rz = math.rad(rot[1] or 0), math.rad(rot[2] or 0), math.rad(rot[3] or 0)
	local rotCF
	if order == "YXZ" then
		rotCF = CFrame.fromEulerAnglesYXZ(rx, ry, rz)
	else
		rotCF = CFrame.fromEulerAnglesXYZ(rx, ry, rz)
	end
	return CFrame.new(pos[1] or 0, pos[2] or 0, pos[3] or 0) * rotCF
end

local function opBuildAnimation(payload)
	local rig, err = resolvePath(payload.rig_path or "SELECTION")
	if not rig then
		error(err, 0)
	end
	if not rig:IsA("Model") then
		error("Rig path must resolve to a Model: " .. getFullPath(rig), 0)
	end

	local animName = tostring(payload.name or "NewAnimation")
	local format = payload.format or "KeyframeSequence"
	local loop = payload.loop == true
	local priorityName = payload.priority or "Action"
	local priorityEnum = Enum.AnimationPriority.Action
	pcall(function()
		priorityEnum = Enum.AnimationPriority[priorityName]
	end)

	local keyframes = payload.keyframes or {}
	if #keyframes == 0 then
		error("At least one keyframe is required", 0)
	end

	local sortedKfs = {}
	for i, kf in ipairs(keyframes) do
		table.insert(sortedKfs, {
			index = i,
			time = tonumber(kf.time) or 0,
			name = kf.name,
			markers = kf.markers or {},
			poses = kf.poses or {},
		})
	end
	table.sort(sortedKfs, function(a, b)
		if a.time == b.time then
			return a.index < b.index
		end
		return a.time < b.time
	end)

	local _, motors, bones, motorByPart1 = collectRigJoints(rig)
	local parentMap = {}
	for _, m in ipairs(motors) do
		if m.Part0 and m.Part1 then
			parentMap[m.Part1.Name] = m.Part0.Name
		end
	end
	for _, b in ipairs(bones) do
		if b.Parent and (b.Parent:IsA("Bone") or b.Parent:IsA("BasePart")) and not parentMap[b.Name] then
			parentMap[b.Name] = b.Parent.Name
		end
	end

	local rootName = findRigRootName(rig, motors, motorByPart1)

	local function ensureChain(included, jointName)
		local cur = jointName
		local guard = 0
		while cur and not included[cur] and guard < 64 do
			guard += 1
			included[cur] = true
			cur = parentMap[cur]
		end
	end

	local duration = sortedKfs[#sortedKfs].time
	local markerCount = 0

	return withRecording("Build Animation: " .. animName, function()
		local animSaves = rig:FindFirstChild("AnimSaves")
		if not animSaves then
			animSaves = Instance.new("Model")
			animSaves.Name = "AnimSaves"
			animSaves.Parent = rig
		end

		local existing = animSaves:FindFirstChild(animName)
		if existing then
			existing:Destroy()
		end

		if format == "CurveAnimation" then
			local ca = Instance.new("CurveAnimation")
			ca.Name = animName
			ca.Loop = loop
			ca.Priority = priorityEnum

			local jointFolders = {}
			local function getJointFolder(jName)
				if jointFolders[jName] then
					return jointFolders[jName]
				end
				local folder = Instance.new("Folder")
				folder.Name = jName
				local parentName = parentMap[jName]
				if parentName then
					folder.Parent = getJointFolder(parentName)
				else
					folder.Parent = ca
				end
				jointFolders[jName] = folder
				return folder
			end

			local posCurves = {}
			local rotCurves = {}

			local function getCurves(jName, eulerOrder)
				local folder = getJointFolder(jName)
				if not posCurves[jName] then
					local vc = Instance.new("Vector3Curve")
					vc.Name = "Position"
					vc.Parent = folder
					posCurves[jName] = vc
				end
				if not rotCurves[jName] then
					local rc = Instance.new("EulerRotationCurve")
					rc.Name = "Rotation"
					pcall(function()
						rc.RotationOrder = eulerOrder == "YXZ" and Enum.RotationOrder.YXZ or Enum.RotationOrder.XYZ
					end)
					rc.Parent = folder
					rotCurves[jName] = rc
				end
				return posCurves[jName], rotCurves[jName]
			end

			local markerCurve = nil
			for _, kf in ipairs(sortedKfs) do
				for _, m in ipairs(kf.markers) do
					if not markerCurve then
						markerCurve = Instance.new("MarkerCurve")
						markerCurve.Name = "Markers"
						markerCurve.Parent = ca
					end
					markerCurve:InsertMarkerAtTime(kf.time, tostring(m.name))
					markerCount += 1
				end

				for jointName, spec in pairs(kf.poses) do
					local vc, rc = getCurves(jointName, spec.euler_order)
					local pos = spec.pos or { 0, 0, 0 }
					local rot = spec.rot_deg or { 0, 0, 0 }
					local interp = Enum.KeyInterpolationMode.Linear
					if spec.easing_style == "Constant" then
						interp = Enum.KeyInterpolationMode.Constant
					elseif spec.easing_style == "Cubic" or spec.easing_style == "CubicV2" then
						interp = Enum.KeyInterpolationMode.Cubic
					end

					vc:X():InsertKey(FloatCurveKey.new(kf.time, pos[1] or 0, interp))
					vc:Y():InsertKey(FloatCurveKey.new(kf.time, pos[2] or 0, interp))
					vc:Z():InsertKey(FloatCurveKey.new(kf.time, pos[3] or 0, interp))

					rc:X():InsertKey(FloatCurveKey.new(kf.time, math.rad(rot[1] or 0), interp))
					rc:Y():InsertKey(FloatCurveKey.new(kf.time, math.rad(rot[2] or 0), interp))
					rc:Z():InsertKey(FloatCurveKey.new(kf.time, math.rad(rot[3] or 0), interp))
				end
			end

			ca.Parent = animSaves
			local previewId = nil
			local okReg, regVal = pcall(function()
				return KeyframeSequenceProvider:RegisterKeyframeSequence(ca)
			end)
			if okReg then
				previewId = regVal
			end

			return {
				anim_path = getFullPath(ca),
				format = "CurveAnimation",
				preview_asset_id = previewId,
				duration = round(duration, 4),
				keyframe_count = #sortedKfs,
				marker_count = markerCount,
			}
		end

		local kfs = Instance.new("KeyframeSequence")
		kfs.Name = animName
		kfs.Loop = loop
		kfs.Priority = priorityEnum

		for i, kfData in ipairs(sortedKfs) do
			local kf = Instance.new("Keyframe")
			kf.Name = kfData.name or ("KF_" .. tostring(i))
			kf.Time = kfData.time

			for _, m in ipairs(kfData.markers) do
				local marker = Instance.new("KeyframeMarker")
				marker.Name = tostring(m.name)
				marker.Value = tostring(m.value or "")
				marker.Parent = kf
				markerCount += 1
			end

			local included = {}
			for jointName in pairs(kfData.poses) do
				ensureChain(included, jointName)
			end
			if rootName then
				included[rootName] = true
			end

			local poseInstances = {}
			local function getOrCreatePose(jointName)
				if poseInstances[jointName] then
					return poseInstances[jointName]
				end
				local pose = Instance.new("Pose")
				pose.Name = jointName

				local spec = kfData.poses[jointName]
				if spec then
					pose.CFrame = buildPoseCFrame(spec)
					pose.Weight = spec.weight ~= nil and tonumber(spec.weight) or 1
					pose.EasingStyle = parsePoseEasingStyle(spec.easing_style)
					pose.EasingDirection = parsePoseEasingDirection(spec.easing_dir)
				else
					pose.CFrame = CFrame.identity
					pose.Weight = 0
					pose.EasingStyle = Enum.PoseEasingStyle.Linear
					pose.EasingDirection = Enum.PoseEasingDirection.In
				end

				local pName = parentMap[jointName]
				if pName and included[pName] then
					pose.Parent = getOrCreatePose(pName)
				else
					pose.Parent = kf
				end

				poseInstances[jointName] = pose
				return pose
			end

			for jointName in pairs(included) do
				getOrCreatePose(jointName)
			end

			kf.Parent = kfs
		end

		kfs.Parent = animSaves
		local previewId = nil
		local okReg, regVal = pcall(function()
			return KeyframeSequenceProvider:RegisterKeyframeSequence(kfs)
		end)
		if okReg then
			previewId = regVal
		end

		return {
			anim_path = getFullPath(kfs),
			format = "KeyframeSequence",
			preview_asset_id = previewId,
			duration = round(duration, 4),
			keyframe_count = #sortedKfs,
			marker_count = markerCount,
		}
	end)
end

local POSE_TO_TWEEN_STYLE = {
	[Enum.PoseEasingStyle.Cubic] = Enum.EasingStyle.Cubic,
	[Enum.PoseEasingStyle.CubicV2] = Enum.EasingStyle.Cubic,
	[Enum.PoseEasingStyle.Elastic] = Enum.EasingStyle.Elastic,
	[Enum.PoseEasingStyle.Bounce] = Enum.EasingStyle.Bounce,
}

local POSE_TO_TWEEN_DIR = {
	[Enum.PoseEasingDirection.In] = Enum.EasingDirection.In,
	[Enum.PoseEasingDirection.Out] = Enum.EasingDirection.Out,
	[Enum.PoseEasingDirection.InOut] = Enum.EasingDirection.InOut,
}

local FLIPPED_TWEEN_DIR = {
	[Enum.EasingDirection.In] = Enum.EasingDirection.Out,
	[Enum.EasingDirection.Out] = Enum.EasingDirection.In,
	[Enum.EasingDirection.InOut] = Enum.EasingDirection.InOut,
}

-- Legacy PoseEasingStyle.Cubic plays its direction reversed at runtime; CubicV2 does not.
local LEGACY_REVERSED_STYLES = {
	[Enum.PoseEasingStyle.Cubic] = true,
}

local function evalPoseEasing(alpha, poseEasingStyle, poseEasingDir)
	alpha = math.clamp(alpha, 0, 1)
	if poseEasingStyle == Enum.PoseEasingStyle.Constant then
		return alpha >= 1 and 1 or 0
	end

	local tweenStyle = POSE_TO_TWEEN_STYLE[poseEasingStyle]
	if not tweenStyle then
		return alpha
	end

	local tweenDir = POSE_TO_TWEEN_DIR[poseEasingDir] or Enum.EasingDirection.In
	if LEGACY_REVERSED_STYLES[poseEasingStyle] then
		tweenDir = FLIPPED_TWEEN_DIR[tweenDir]
	end

	return TweenService:GetValue(alpha, tweenStyle, tweenDir)
end

local function sampleKeyframeSequence(kfs, t)
	local tracks = {}
	local keyframes = {}
	for _, child in ipairs(kfs:GetChildren()) do
		if child:IsA("Keyframe") then
			table.insert(keyframes, child)
		end
	end
	table.sort(keyframes, function(a, b)
		return a.Time < b.Time
	end)

	for _, kf in ipairs(keyframes) do
		for _, desc in ipairs(kf:GetDescendants()) do
			if desc:IsA("Pose") and desc.Weight > 0 then
				if not tracks[desc.Name] then
					tracks[desc.Name] = {}
				end
				table.insert(tracks[desc.Name], {
					time = kf.Time,
					cframe = desc.CFrame,
					weight = desc.Weight,
					easingStyle = desc.EasingStyle,
					easingDir = desc.EasingDirection,
				})
			end
		end
	end

	local sampled = {}
	for jointName, keys in pairs(tracks) do
		if #keys == 1 or t <= keys[1].time then
			sampled[jointName] = keys[1].cframe
		elseif t >= keys[#keys].time then
			sampled[jointName] = keys[#keys].cframe
		else
			local prevKey = keys[1]
			local nextKey = keys[#keys]
			for i = 1, #keys - 1 do
				if t >= keys[i].time and t <= keys[i + 1].time then
					prevKey = keys[i]
					nextKey = keys[i + 1]
					break
				end
			end
			local span = nextKey.time - prevKey.time
			if span <= 1e-6 then
				sampled[jointName] = nextKey.cframe
			else
				local rawAlpha = (t - prevKey.time) / span
				local eased = evalPoseEasing(rawAlpha, prevKey.easingStyle, prevKey.easingDir)
				sampled[jointName] = prevKey.cframe:Lerp(nextKey.cframe, eased)
			end
		end
	end
	return sampled
end

local function computeRigFraming(rig)
	local boxCF, boxSize = rig:GetBoundingBox()
	local forward = boxCF.LookVector
	local right = boxCF.RightVector
	local hrp = rig:FindFirstChild("HumanoidRootPart")
	if hrp and hrp:IsA("BasePart") then
		forward = hrp.CFrame.LookVector
		right = hrp.CFrame.RightVector
	end
	return {
		center = boxCF.Position,
		maxDim = math.max(boxSize.X, boxSize.Y, boxSize.Z, 2),
		forward = forward,
		right = right,
	}
end

local function cameraCFrameFromFraming(framing, angle, distanceOverride)
	local center = framing.center
	local maxDim = framing.maxDim
	local forward = framing.forward
	local right = framing.right
	local dist = distanceOverride or (maxDim * 1.85)
	local up = Vector3.new(0, 1, 0)

	local offset
	if angle == "front" then
		offset = forward * dist + up * (maxDim * 0.08)
	elseif angle == "side_right" then
		offset = right * dist + up * (maxDim * 0.08)
	elseif angle == "side_left" then
		offset = -right * dist + up * (maxDim * 0.08)
	elseif angle == "back_34" then
		offset = (-forward * 0.72 - right * 0.65 + up * 0.25).Unit * dist
	elseif angle == "top" then
		offset = (up * 0.96 + forward * 0.28).Unit * (dist * 1.15)
	else
		offset = (forward * 0.72 + right * 0.65 + up * 0.22).Unit * dist
	end

	return CFrame.lookAt(center + offset, center, up)
end

local function computeRigCameraCFrame(rig, angle, distanceOverride)
	return cameraCFrameFromFraming(computeRigFraming(rig), angle, distanceOverride)
end

local function getViewportSize()
	local cam = workspace.CurrentCamera
	if not cam then
		return nil
	end
	return { math.floor(cam.ViewportSize.X + 0.5), math.floor(cam.ViewportSize.Y + 0.5) }
end

local function armExpiry(state, getActive, restoreFn)
	state.expiresAt = os.clock() + PREVIEW_TTL_SECONDS
	task.spawn(function()
		while getActive() == state do
			local remaining = state.expiresAt - os.clock()
			if remaining <= 0 then
				restoreFn()
				return
			end
			task.wait(remaining)
		end
	end)
end

local function touchExpiry(state)
	state.expiresAt = os.clock() + PREVIEW_TTL_SECONDS
end

local function waitRenderFrames(count)
	for _ = 1, (count or 2) do
		RunService.RenderStepped:Wait()
	end
end

local function restorePreviewState()
	if not activePreview then
		return
	end
	local state = activePreview
	activePreview = nil

	for motor, origTransform in pairs(state.motorTransforms) do
		pcall(function()
			if motor and motor.Parent then
				motor.Transform = origTransform
			end
		end)
	end
	for bone, origTransform in pairs(state.boneTransforms) do
		pcall(function()
			if bone and bone.Parent then
				bone.Transform = origTransform
			end
		end)
	end

	local cam = workspace.CurrentCamera
	if cam and state.cameraCFrame then
		pcall(function()
			cam.CameraType = state.cameraType or Enum.CameraType.Fixed
			cam.CFrame = state.cameraCFrame
			if state.cameraFocus then
				cam.Focus = state.cameraFocus
			end
		end)
	end
end

local function opPreviewPrepare(payload)
	restorePreviewState()

	local rig, errRig = resolvePath(payload.rig_path)
	if not rig or not rig:IsA("Model") then
		error(errRig or ("Rig path must be a Model: " .. tostring(payload.rig_path)), 0)
	end
	local anim, errAnim = resolvePath(payload.anim_path)
	if not anim or not anim:IsA("KeyframeSequence") then
		error(errAnim or ("Animation path must be a KeyframeSequence: " .. tostring(payload.anim_path)), 0)
	end

	local cam = workspace.CurrentCamera
	if not cam then
		error("workspace.CurrentCamera is nil", 0)
	end

	local _, motors, bones = collectRigJoints(rig)
	local motorByPart1 = {}
	local motorTransforms = {}
	for _, m in ipairs(motors) do
		motorTransforms[m] = m.Transform
		if m.Part1 then
			motorByPart1[m.Part1.Name] = m
		end
	end
	local boneByName = {}
	local boneTransforms = {}
	for _, b in ipairs(bones) do
		boneTransforms[b] = b.Transform
		boneByName[b.Name] = b
	end

	local humanoid = rig:FindFirstChildOfClass("Humanoid")
	local animator = humanoid and humanoid:FindFirstChildOfClass("Animator")
	if animator then
		pcall(function()
			for _, track in ipairs(animator:GetPlayingAnimationTracks()) do
				track:Stop(0)
			end
		end)
	end

	local sid = HttpService:GenerateGUID(false)
	activePreview = {
		sessionId = sid,
		rig = rig,
		anim = anim,
		motorByPart1 = motorByPart1,
		boneByName = boneByName,
		motorTransforms = motorTransforms,
		boneTransforms = boneTransforms,
		cameraCFrame = cam.CFrame,
		cameraType = cam.CameraType,
		cameraFocus = cam.Focus,
		framing = computeRigFraming(rig),
	}

	armExpiry(activePreview, function()
		return activePreview
	end, restorePreviewState)

	local maxTime = 0
	for _, child in ipairs(anim:GetChildren()) do
		if child:IsA("Keyframe") and child.Time > maxTime then
			maxTime = child.Time
		end
	end

	return {
		session_id = sid,
		rig_name = rig.Name,
		duration = round(maxTime, 4),
	}
end

local function opPreviewPoseApply(payload)
	if not activePreview or activePreview.sessionId ~= payload.session_id then
		error("No matching active preview session", 0)
	end
	local state = activePreview
	touchExpiry(state)
	local t = tonumber(payload.time) or 0
	local angle = payload.angle or "front_34"
	local dist = payload.camera_distance and tonumber(payload.camera_distance) or nil

	local sampled = sampleKeyframeSequence(state.anim, t)
	for _, motor in pairs(state.motorByPart1) do
		motor.Transform = CFrame.identity
	end
	for _, bone in pairs(state.boneByName) do
		bone.Transform = CFrame.identity
	end

	local applied = 0
	for jointName, cf in pairs(sampled) do
		local motor = state.motorByPart1[jointName]
		if motor then
			motor.Transform = cf
			applied += 1
		end
		local bone = state.boneByName[jointName]
		if bone then
			bone.Transform = cf
			applied += 1
		end
	end

	local cam = workspace.CurrentCamera
	cam.CameraType = Enum.CameraType.Scriptable
	cam.CFrame = cameraCFrameFromFraming(state.framing, angle, dist)

	waitRenderFrames(2)
	touchExpiry(state)

	return {
		ok = true,
		time = t,
		angle = angle,
		applied_joints = applied,
		viewport_size = getViewportSize(),
	}
end

local function opPreviewRestore(payload)
	if activePreview and (not payload.session_id or activePreview.sessionId == payload.session_id) then
		restorePreviewState()
	end
	return { ok = true }
end

local function restoreViewportState()
	if not activeViewport then
		return
	end
	local state = activeViewport
	activeViewport = nil
	local cam = workspace.CurrentCamera
	if cam and state.cameraCFrame then
		pcall(function()
			cam.CameraType = state.cameraType or Enum.CameraType.Fixed
			cam.CFrame = state.cameraCFrame
			if state.cameraFocus then
				cam.Focus = state.cameraFocus
			end
		end)
	end
end

local function runLuauCaptured(code, recordingName)
	local logs = {}
	local chunk, compileErr = loadstring(code)
	if not chunk then
		error("Luau syntax error: " .. tostring(compileErr), 0)
	end

	local env = setmetatable({
		print = function(...)
			local parts = {}
			for i = 1, select("#", ...) do
				parts[i] = tostring(select(i, ...))
			end
			local msg = table.concat(parts, "\t")
			table.insert(logs, { level = "output", message = msg })
			print(msg)
		end,
		warn = function(...)
			local parts = {}
			for i = 1, select("#", ...) do
				parts[i] = tostring(select(i, ...))
			end
			local msg = table.concat(parts, "\t")
			table.insert(logs, { level = "warning", message = msg })
			warn(msg)
		end,
	}, { __index = getfenv(0) })
	setfenv(chunk, env)

	local execFn = function()
		return table.pack(chunk())
	end

	local packed
	if recordingName then
		packed = withRecording(recordingName, execFn)
	else
		packed = execFn()
	end

	local returnValues = {}
	for i = 1, packed.n do
		returnValues[i] = serializeValue(packed[i])
	end

	return {
		ok = true,
		return_value = packed.n == 1 and returnValues[1] or (packed.n > 1 and returnValues or nil),
		logs = logs,
	}
end

local function opViewportPrepare(payload)
	restoreViewportState()
	local cam = workspace.CurrentCamera
	if not cam then
		error("workspace.CurrentCamera is nil", 0)
	end

	local sid = HttpService:GenerateGUID(false)
	activeViewport = {
		sessionId = sid,
		cameraCFrame = cam.CFrame,
		cameraType = cam.CameraType,
		cameraFocus = cam.Focus,
	}

	armExpiry(activeViewport, function()
		return activeViewport
	end, restoreViewportState)

	if payload.camera_cframe then
		local pos = payload.camera_cframe.pos
		local lookAt = payload.camera_cframe.look_at
		cam.CameraType = Enum.CameraType.Scriptable
		cam.CFrame = CFrame.lookAt(
			Vector3.new(pos[1], pos[2], pos[3]),
			Vector3.new(lookAt[1], lookAt[2], lookAt[3])
		)
	elseif payload.target_path then
		local target, err = resolvePath(payload.target_path)
		if not target then
			restoreViewportState()
			error(err, 0)
		end
		cam.CameraType = Enum.CameraType.Scriptable
		if target:IsA("Model") then
			cam.CFrame = computeRigCameraCFrame(target, "front_34", nil)
		elseif target:IsA("BasePart") then
			local dist = math.max(target.Size.X, target.Size.Y, target.Size.Z, 2) * 2.2
			local pos = target.Position + Vector3.new(dist * 0.7, dist * 0.45, dist * 0.7)
			cam.CFrame = CFrame.lookAt(pos, target.Position)
		end
	end

	local preLogs = nil
	if payload.pre_luau and payload.pre_luau ~= "" then
		local res = runLuauCaptured(payload.pre_luau, "MCP Viewport Pre-Capture")
		preLogs = res.logs
	end

	waitRenderFrames(2)
	if activeViewport and activeViewport.sessionId == sid then
		touchExpiry(activeViewport)
	end

	return { session_id = sid, pre_logs = preLogs, viewport_size = getViewportSize() }
end

local function opViewportInfo()
	return { viewport_size = getViewportSize() }
end

local function opViewportRestore(payload)
	if activeViewport and (not payload.session_id or activeViewport.sessionId == payload.session_id) then
		restoreViewportState()
	end
	return { ok = true }
end

local function ensureParentPath(pathStr)
	local segments = splitPath(pathStr)
	if segments[1] == "game" then
		table.remove(segments, 1)
	end
	if #segments == 0 then
		error("Invalid script path: " .. tostring(pathStr), 0)
	end
	local leafName = table.remove(segments)

	local current = nil
	if #segments == 0 then
		error("Script path must include a parent service (e.g. game.ServerScriptService.MyScript): " .. pathStr, 0)
	end

	local first = segments[1]
	local okService, svc = pcall(function()
		return game:GetService(first)
	end)
	if okService and svc then
		current = svc
	else
		error("Unknown top-level service '" .. first .. "' in path: " .. pathStr, 0)
	end

	for idx = 2, #segments do
		local seg = segments[idx]
		local child = current:FindFirstChild(seg)
		if not child then
			child = Instance.new("Folder")
			child.Name = seg
			child.Parent = current
		end
		current = child
	end

	return current, leafName
end

local function setScriptSourceSafe(scriptInst, newSource)
	if ScriptEditorService and ScriptEditorService.UpdateSourceAsync then
		local ok = pcall(function()
			ScriptEditorService:UpdateSourceAsync(scriptInst, function()
				return newSource
			end)
		end)
		if ok then
			return "ScriptEditorService"
		end
	end
	scriptInst.Source = newSource
	return "Source"
end

local function validateLuauSyntax(source)
	local fn, err = loadstring(source)
	if not fn then
		return false, tostring(err)
	end
	return true, nil
end

local function opScripts(payload)
	local action = payload.action
	local operations = payload.operations or {}
	local results = {}

	if action == "read" then
		for _, op in ipairs(operations) do
			local inst, err = resolvePath(op.path)
			if not inst then
				table.insert(results, { path = op.path, ok = false, error = err })
			elseif not inst:IsA("LuaSourceContainer") then
				table.insert(results, { path = op.path, ok = false, error = "Instance is not a script: " .. inst.ClassName })
			else
				local src = inst.Source
				local _, lines = src:gsub("\n", "\n")
				table.insert(results, {
					path = getFullPath(inst),
					className = inst.ClassName,
					ok = true,
					source = src,
					line_count = lines + 1,
				})
			end
		end
		return { action = action, results = results }
	end

	return withRecording("MCP Script " .. tostring(action), function()
		for _, op in ipairs(operations) do
			if action == "write" then
				local src = op.source or ""
				local valid, syntaxErr = validateLuauSyntax(src)
				if not valid then
					table.insert(results, {
						path = op.path,
						ok = false,
						syntax_valid = false,
						error = "Syntax error: " .. tostring(syntaxErr),
					})
				else
					local inst = resolvePath(op.path)
					local created = false
					if not inst then
						local parent, leafName = ensureParentPath(op.path)
						local cls = op.class_name or "ModuleScript"
						inst = Instance.new(cls)
						inst.Name = leafName
						inst.Parent = parent
						created = true
					elseif not inst:IsA("LuaSourceContainer") then
						table.insert(results, { path = op.path, ok = false, error = "Existing instance is not a script: " .. inst.ClassName })
						continue
					end
					local method = setScriptSourceSafe(inst, src)
					local _, lines = src:gsub("\n", "\n")
					table.insert(results, {
						path = getFullPath(inst),
						className = inst.ClassName,
						ok = true,
						created = created,
						syntax_valid = true,
						method = method,
						line_count = lines + 1,
					})
				end
			elseif action == "patch" then
				local inst, err = resolvePath(op.path)
				if not inst then
					table.insert(results, { path = op.path, ok = false, error = err })
				elseif not inst:IsA("LuaSourceContainer") then
					table.insert(results, { path = op.path, ok = false, error = "Instance is not a script: " .. inst.ClassName })
				else
					local src = inst.Source
					local replacements = op.replacements or {}
					local patchErr = nil
					local appliedCount = 0
					for idx, rep in ipairs(replacements) do
						local oldText = rep.old_text or ""
						local newText = rep.new_text or ""
						local startIdx, endIdx = string.find(src, oldText, 1, true)
						if not startIdx then
							patchErr = "Replacement #" .. tostring(idx) .. " old_text not found in " .. op.path
							break
						end
						src = string.sub(src, 1, startIdx - 1) .. newText .. string.sub(src, endIdx + 1)
						appliedCount += 1
					end
					if patchErr then
						table.insert(results, { path = op.path, ok = false, error = patchErr })
					else
						local valid, syntaxErr = validateLuauSyntax(src)
						if not valid then
							table.insert(results, {
								path = op.path,
								ok = false,
								syntax_valid = false,
								error = "Patched code has syntax error: " .. tostring(syntaxErr),
							})
						else
							local method = setScriptSourceSafe(inst, src)
							table.insert(results, {
								path = getFullPath(inst),
								className = inst.ClassName,
								ok = true,
								syntax_valid = true,
								method = method,
								applied_replacements = appliedCount,
							})
						end
					end
				end
			end
		end
		return { action = action, results = results }
	end)
end

local function opRunLuau(payload)
	local code = tostring(payload.code or "")
	local recordingName = tostring(payload.recording_name or "AI Luau Execution")
	return runLuauCaptured(code, recordingName)
end

local function opOutput(payload)
	local limit = math.clamp(tonumber(payload.limit) or 50, 1, LOG_BUFFER_MAX)
	local filter = payload.level_filter or "all"
	local clear = payload.clear == true

	local matched = {}
	for _, entry in ipairs(logBuffer) do
		if filter == "all" or entry.level == filter then
			table.insert(matched, entry)
		end
	end

	local startIdx = math.max(1, #matched - limit + 1)
	local out = {}
	for i = startIdx, #matched do
		table.insert(out, matched[i])
	end

	local totalBuffered = #logBuffer
	if clear then
		table.clear(logBuffer)
	end

	return {
		count = #out,
		total_buffered = totalBuffered,
		cleared = clear,
		entries = out,
	}
end

local HANDLERS = {
	inspect = opInspect,
	inspect_rig = opInspectRig,
	build_animation = opBuildAnimation,
	preview_prepare = opPreviewPrepare,
	preview_pose_apply = opPreviewPoseApply,
	preview_restore = opPreviewRestore,
	viewport_prepare = opViewportPrepare,
	viewport_restore = opViewportRestore,
	viewport_info = opViewportInfo,
	scripts = opScripts,
	run_luau = opRunLuau,
	output = opOutput,
}

local function postJson(path, bodyTable)
	return HttpService:RequestAsync({
		Url = baseUrl .. path,
		Method = "POST",
		Headers = { ["Content-Type"] = "application/json" },
		Body = HttpService:JSONEncode(bodyTable),
	})
end

local function setConnected(state, reason)
	if connected ~= state then
		connected = state
		if state then
			lastError = nil
			print("[MCP Bridge] Connected to " .. baseUrl .. " (" .. game.Name .. ")")
		elseif reason then
			lastError = reason
			warn("[MCP Bridge] Disconnected: " .. reason)
		end
		updateButtonUi(state and "connected" or "disconnected")
	elseif not state and reason and reason ~= lastError then
		lastError = reason
		warn("[MCP Bridge] Connection error: " .. reason)
	end
end

local function startLoops()
	loopToken += 1
	local myToken = loopToken

	task.spawn(function()
		while enabled and myToken == loopToken do
			local ok, err = pcall(function()
				postJson("/heartbeat", {
					placeName = game.Name,
					placeId = game.PlaceId,
					sessionId = sessionId,
				})
			end)
			if ok then
				setConnected(true)
			else
				setConnected(false, tostring(err))
			end
			task.wait(HEARTBEAT_INTERVAL)
		end
	end)

	task.spawn(function()
		while enabled and myToken == loopToken do
			local query = "?placeName=" .. HttpService:UrlEncode(game.Name) .. "&placeId=" .. tostring(game.PlaceId)
			local ok, resp = pcall(function()
				return HttpService:RequestAsync({
					Url = baseUrl .. "/poll" .. query,
					Method = "GET",
				})
			end)

			if not enabled or myToken ~= loopToken then
				break
			end

			if not ok then
				setConnected(false, tostring(resp))
				task.wait(2)
			elseif resp.StatusCode == 204 then
				setConnected(true)
			elseif resp.StatusCode == 200 then
				setConnected(true)
				local decodeOk, cmd = pcall(function()
					return HttpService:JSONDecode(resp.Body)
				end)
				if decodeOk and type(cmd) == "table" and cmd.id and cmd.op then
					local handler = HANDLERS[cmd.op]
					local resultPayload
					if not handler then
						resultPayload = {
							id = cmd.id,
							ok = false,
							error = "Unknown Studio bridge op: " .. tostring(cmd.op),
						}
					else
						local callOk, callData = xpcall(function()
							return handler(cmd.payload or {})
						end, function(e)
							return tostring(e) .. "\n" .. debug.traceback("", 2)
						end)
						if callOk then
							resultPayload = { id = cmd.id, ok = true, data = callData }
						else
							resultPayload = { id = cmd.id, ok = false, error = tostring(callData) }
						end
					end
					pcall(function()
						postJson("/result", resultPayload)
					end)
				end
			else
				task.wait(1)
			end
		end
	end)
end

toggleButton.Click:Connect(function()
	enabled = not enabled
	if enabled then
		lastError = nil
		print("[MCP Bridge] Enabling bridge on " .. baseUrl .. "...")
		updateButtonUi("connecting")
		startLoops()
	else
		loopToken += 1
		connected = false
		restorePreviewState()
		restoreViewportState()
		updateButtonUi("off")
		print("[MCP Bridge] Disabled.")
	end
end)

plugin.Unloading:Connect(function()
	enabled = false
	loopToken += 1
	restorePreviewState()
	restoreViewportState()
	if logConn then
		logConn:Disconnect()
	end
end)
